/**
 * chart-sub.js 單元測試（WB-20261210-01 · 規格 §8）
 *
 * 驗的是**數字對不對**，不是「函式有沒有回東西」。
 * 每個指標都用一組能手算的輸入，把期望值寫死，
 * 這樣「實作改壞」與「刻意改語意」都會被區分出來。
 */
'use strict';

const path = require('path');
const CS = require(path.join(__dirname, '..', 'public', 'chart-sub.js'));

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}
function near(a, b, eps) {
  eps = eps == null ? 1e-6 : eps;
  return a != null && b != null && Math.abs(a - b) <= eps;
}

/* ==================== A. 基礎：sma / ema ==================== */
console.log('\nA. 基礎 sma / ema');

const s1 = CS.sma([1, 2, 3, 4, 5], 3);
ok('sma 前 period-1 根為 null', s1[0] === null && s1[1] === null);
ok('sma(3) 第三根 = (1+2+3)/3 = 2', near(s1[2], 2), String(s1[2]));
ok('sma(3) 第五根 = (3+4+5)/3 = 4', near(s1[4], 4), String(s1[4]));
ok('sma 長度與輸入一致', s1.length === 5);

const s2 = CS.sma([1, 2], 5);
ok('資料不足時全為 null 且不拋錯', s2.length === 2 && s2[0] === null && s2[1] === null);
ok('空陣列回空陣列', CS.sma([], 3).length === 0);
ok('period 為 0 時不除以 0（全 null）', CS.sma([1, 2, 3], 0).every((v) => v === null));

/* ema 手算：period 2，k = 2/3。種子 = 第一個值。
   v0=1 → 1
   v1=2 → 2*(2/3) + 1*(1/3) = 5/3
   v2=3 → 3*(2/3) + (5/3)*(1/3) = 2 + 5/9 = 23/9 */
const e1 = CS.ema([1, 2, 3], 2);
ok('ema 以第一值為種子', near(e1[0], 1), String(e1[0]));
ok('ema 第二根 = 5/3', near(e1[1], 5 / 3), String(e1[1]));
ok('ema 第三根 = 23/9', near(e1[2], 23 / 9), String(e1[2]));

/* ==================== B. RSI ==================== */
console.log('\nB. RSI');

/* 單調上漲：avgLoss = 0 → RSI = 100 */
const up = [];
for (let i = 0; i < 20; i += 1) up.push(100 + i);
const rUp = CS.rsi(up, 14);
ok('單調上漲 RSI = 100', near(rUp[14], 100), String(rUp[14]));
ok('RSI 前 14 根為 null', rUp.slice(0, 14).every((v) => v === null));

/* 單調下跌：avgGain = 0 → RSI = 0 */
const down = [];
for (let i = 0; i < 20; i += 1) down.push(100 - i);
const rDn = CS.rsi(down, 14);
ok('單調下跌 RSI = 0', near(rDn[14], 0), String(rDn[14]));

/* 資料不足 */
ok('資料不足 14 根 → 全 null', CS.rsi([1, 2, 3], 14).every((v) => v === null));
ok('RSI 不會產生 NaN', rUp.concat(rDn).every((v) => v === null || isFinite(v)));

/* ==================== C. MACD ==================== */
console.log('\nC. MACD');

const flat = [];
for (let i = 0; i < 60; i += 1) flat.push(100);
const mFlat = CS.macd(flat, 12, 26, 9);
ok('橫盤 DIF 收斂到 0', Math.abs(mFlat.dif[59]) < 1e-6, String(mFlat.dif[59]));
ok('橫盤 DEA 收斂到 0', Math.abs(mFlat.dea[59]) < 1e-6, String(mFlat.dea[59]));
ok('橫盤 HIST 收斂到 0', Math.abs(mFlat.hist[59]) < 1e-6, String(mFlat.hist[59]));

/* 上漲趨勢：DIF 應為正 */
const trend = [];
for (let i = 0; i < 80; i += 1) trend.push(100 + i * 0.5);
const mTr = CS.macd(trend, 12, 26, 9);
ok('上漲趨勢 DIF > 0', mTr.dif[79] > 0, String(mTr.dif[79]));
ok('上漲趨勢 HIST > 0（快線在慢線之上）', mTr.hist[79] > 0, String(mTr.hist[79]));

/* hist 有乘 2：histCount = (dif - dea) * 2 */
const iLast = 79;
ok('HIST = (DIF − DEA) × 2',
  near(mTr.hist[iLast], (mTr.dif[iLast] - mTr.dea[iLast]) * 2),
  `hist=${mTr.hist[iLast].toFixed(6)} dif−dea=${(mTr.dif[iLast] - mTr.dea[iLast]).toFixed(6)}`);

/* 三條線長度一致，且都不含 NaN */
ok('MACD 三線長度與輸入一致',
  mTr.dif.length === 80 && mTr.dea.length === 80 && mTr.hist.length === 80);
ok('MACD 不含 NaN',
  mTr.dif.concat(mTr.dea, mTr.hist).every((v) => v === null || isFinite(v)));

/* 與 lib/indicators.js 交叉驗證：同一組輸入，DIF/DEA 應一致 */
const IND = require(path.join(__dirname, '..', 'lib', 'indicators.js'));
const mInd = IND.macd(trend, 12, 26, 9);
let maxDiff = 0;
for (let i = 0; i < 80; i += 1) {
  if (mTr.dif[i] != null && mInd.dif[i] != null) {
    maxDiff = Math.max(maxDiff, Math.abs(mTr.dif[i] - mInd.dif[i]));
  }
}
ok('與 lib/indicators.js 的 MACD.DIF 一致（避免兩份實作語意漂移）',
  maxDiff < 1e-9, 'maxDiff=' + maxDiff);

const rInd = IND.rsi(trend, 14);
const rMe = CS.rsi(trend, 14);
let maxRsi = 0;
for (let i = 0; i < 80; i += 1) {
  if (rMe[i] != null && rInd[i] != null) maxRsi = Math.max(maxRsi, Math.abs(rMe[i] - rInd[i]));
}
ok('與 lib/indicators.js 的 RSI 一致（單調上漲）', maxRsi < 1e-9, 'maxDiff=' + maxRsi);

/*
 * ⚠ 上面那條用「單調上漲」交叉驗證是**不夠的** —— 這是我自己踩到的坑：
 * 單調序列 avgLoss = 0，RSI 恆為 100，跟平滑分母無關。
 * 也就是說，把 `(period-1)/period` 改成 `(period-1)/(period+1)` 這種
 * 明顯錯誤，上面那條依然會過。
 *
 * 所以再補一組**有漲有跌**的序列，讓 Wilder 遞推真的參與計算。
 * 這組序列刻意震盪，avgGain/avgLoss 都不為 0。
 */
const zigzag = [];
for (let i = 0; i < 100; i += 1) {
  zigzag.push(100 + (i % 2 === 0 ? 1 : -1) * (i % 7) + (i % 11) * 0.3);
}
const rzMe = CS.rsi(zigzag, 14);
const rzInd = IND.rsi(zigzag, 14);
let maxZig = 0, compared = 0;
for (let i = 0; i < 100; i += 1) {
  if (rzMe[i] != null && rzInd[i] != null) {
    maxZig = Math.max(maxZig, Math.abs(rzMe[i] - rzInd[i]));
    compared += 1;
  }
}
ok('與 lib/indicators.js 的 RSI 一致（震盪序列，Wilder 遞推真的參與）',
  compared >= 80 && maxZig < 1e-9,
  `比對了 ${compared} 點，maxDiff=${maxZig}`);
ok('震盪序列的 RSI 不是 0 也不是 100（證明平滑確實有作用）',
  rzMe[99] > 0 && rzMe[99] < 100, 'RSI=' + rzMe[99].toFixed(4));

/* ==================== D. KDJ ==================== */
console.log('\nD. KDJ');

/* 手算最小案例：n=9，但要 9 根才有值。
   造一組連續同價 → HHV==LLV → RSV 取 50 → K/D 從 50 開始不動 */
const flat9 = [];
for (let i = 0; i < 12; i += 1) flat9.push(50);
const kFlat = CS.kdj(flat9, flat9, flat9, 9, 3, 3);
ok('同價時 RSV 取 50（不除以 0）', near(kFlat.k[8], 50), String(kFlat.k[8]));
ok('同價時 D 也停在 50', near(kFlat.d[8], 50), String(kFlat.d[8]));
ok('同價時 J = 3K−2D = 50', near(kFlat.j[8], 50), String(kFlat.j[8]));
ok('KDJ 前 8 根為 null', kFlat.k.slice(0, 8).every((v) => v === null));

/* 收盤在高點 → RSV = 100 → K 向上 */
const highs = [], lows = [], closes = [];
for (let i = 0; i < 12; i += 1) {
  highs.push(110);
  lows.push(90);
  closes.push(i === 11 ? 110 : 100);  /* 最後一根收在最高 */
}
const kUp = CS.kdj(highs, lows, closes, 9, 3, 3);
ok('收在最高時 K 明顯上升（> 50）', kUp.k[11] > 50, String(kUp.k[11]));
ok('J = 3K − 2D 恆成立',
  near(kUp.j[11], 3 * kUp.k[11] - 2 * kUp.d[11]),
  `J=${kUp.j[11].toFixed(4)}`);
ok('KDJ 不含 NaN', kUp.k.concat(kUp.d, kUp.j).every((v) => v === null || isFinite(v)));

/* kdj 對 m1/m2 的平滑：m1=3 → K = (2*prevK + rsv)/3 */
const k2 = CS.kdj(highs, lows, closes, 9, 3, 3);
const expectK11 = (2 * k2.k[10] + 100) / 3;
ok('K 平滑公式 = (2·prevK + RSV)/3', near(k2.k[11], expectK11),
  `實得 ${k2.k[11].toFixed(4)} 期望 ${expectK11.toFixed(4)}`);

/* ==================== E. OBV ==================== */
console.log('\nE. OBV');

const obvC = [10, 11, 10, 10, 12];
const obvV = [100, 200, 300, 400, 500];
const oRes = CS.obv(obvC, obvV);
ok('OBV 第一根為 0', oRes[0] === 0);
ok('上漲加量：0+200=200', oRes[1] === 200, String(oRes[1]));
ok('下跌減量：200−300=−100', oRes[2] === -100, String(oRes[2]));
ok('平盤不變：維持 −100', oRes[3] === -100, String(oRes[3]));
ok('再上漲加量：−100+500=400', oRes[4] === 400, String(oRes[4]));

/* ==================== F. BIAS ==================== */
console.log('\nF. BIAS');

/* 常數序列 → MA = 自己 → BIAS = 0 */
const constSeries = [];
for (let i = 0; i < 30; i += 1) constSeries.push(100);
const bRes = CS.bias(constSeries, [6, 12, 24]);
ok('常數序列 BIAS(6) = 0', near(bRes['6'][29], 0), String(bRes['6'][29]));
ok('常數序列 BIAS(12) = 0', near(bRes['12'][29], 0));
ok('常數序列 BIAS(24) = 0', near(bRes['24'][29], 0));
ok('BIAS 回傳 6/12/24 三條', Object.keys(bRes).sort().join(',') === '12,24,6',
  Object.keys(bRes).join(','));

/* 手算：序列 1..10，BIAS(2) 在最後一根
   MA(2) at idx9 = (9+10)/2 = 9.5，C=10 → (10-9.5)/9.5*100 = 5.263158% */
const seq10 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const b2 = CS.bias(seq10, [2]);
ok('BIAS(2) 手算值 5.2632%', near(b2['2'][9], 5.263157894736842, 1e-9),
  String(b2['2'][9]));
ok('BIAS 前 n-1 根為 null', b2['2'][0] === null);

/* ==================== G. 註冊表完整性 ==================== */
console.log('\nG. 註冊表 DEFS / KEYS');

ok('KEYS 有 7 個指標', CS.KEYS.length === 7, CS.KEYS.join(','));
ok('每個 KEYS 都在 DEFS 裡', CS.KEYS.every((k) => !!CS.DEFS[k]));
ok('每個 DEFS 都有 label/calc/readout',
  CS.KEYS.every((k) => {
    const d = CS.DEFS[k];
    return d && typeof d.label === 'string' && typeof d.calc === 'function'
      && typeof d.readout === 'function';
  }));
ok('規格要求的 6 種指標都在（VOL/TURN/MACD/RSI/KDJ/OBV/BIAS）',
  ['VOL', 'TURN', 'MACD', 'RSI', 'KDJ', 'OBV', 'BIAS']
    .every((k) => CS.KEYS.indexOf(k) >= 0), CS.KEYS.join(','));

/* 每個 calc 都真的能跑，且不拋錯 */
const bars = CS.normalizeBars([
  { o: 10, h: 11, l: 9, c: 10, v: 100 },
  { o: 10, h: 12, l: 10, c: 11, v: 200 },
  { o: 11, h: 13, l: 11, c: 12, v: 150 },
]);
let calcOk = true, calcErr = '';
CS.KEYS.forEach((k) => {
  try {
    const d = CS.DEFS[k];
    const res = d.calc(bars, d.params);
    if (!res) { calcOk = false; calcErr = k + ' 回傳空'; }
  } catch (e) {
    calcOk = false; calcErr = k + ': ' + e.message;
  }
});
ok('每個指標的 calc 都能執行且不拋錯', calcOk, calcErr);

/* ==================== H. 邊界：空 / 單點 / 缺欄位 ==================== */
console.log('\nH. 邊界條件');

ok('normalizeBars 空陣列', CS.normalizeBars([]).closes.length === 0);
ok('normalizeBars(null) 不拋錯', CS.normalizeBars(null).closes.length === 0);

const oneBar = CS.normalizeBars([{ c: 10, v: 5 }]);
ok('單根 K 線：highs/lows 退回 close',
  oneBar.highs[0] === 10 && oneBar.lows[0] === 10, JSON.stringify(oneBar.highs));
ok('單根 K 線：缺 v 時補 0', oneBar.volumes[0] === 5);

const noVol = CS.normalizeBars([{ c: 10 }]);
ok('缺成交量時補 0（不是 NaN）', noVol.volumes[0] === 0);

/* 全空序列不應拋錯 */
try {
  CS.rsi([], 14); CS.macd([], 12, 26, 9); CS.kdj([], [], [], 9, 3, 3);
  CS.obv([], []); CS.bias([], [6]); CS.volumeMA([], 20);
  ok('所有指標吃空陣列都不拋錯', true);
} catch (e) {
  ok('所有指標吃空陣列都不拋錯', false, e.message);
}

/* null / undefined 混入不應產生 NaN */
const messy = [1, null, 3, undefined, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
const messyOut = CS.rsi(messy, 5);
ok('含 null/undefined 的序列不產生 NaN',
  messyOut.every((v) => v === null || isFinite(v)),
  JSON.stringify(messyOut.slice(0, 6)));

/* ==================== I. 層數上限 ==================== */
console.log('\nI. 副圖層數上限');

ok('Node 環境（無 window）預設 3 層', CS.maxLayers() === 3, String(CS.maxLayers()));
/* 模擬手機 */
const savedWin = global.window;
global.window = { innerWidth: 390 };
ok('手機 390px → 2 層', CS.maxLayers() === 2, String(CS.maxLayers()));
global.window = { innerWidth: 1440 };
ok('桌機 1440px → 3 層', CS.maxLayers() === 3, String(CS.maxLayers()));
global.window = savedWin;

/* ==================== 結果 ==================== */
console.log('\n' + '─'.repeat(64));
console.log('結果：' + pass + ' passed / ' + fail + ' failed');
process.exit(fail ? 1 : 0);
