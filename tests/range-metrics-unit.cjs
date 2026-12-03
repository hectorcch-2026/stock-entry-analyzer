/* 區域選取計量參數：單元測試
 *
 * ── 這支在防什麼 ────────────────────────────────────────────
 * lib/range-metrics.js 是前後端共用的雙棲模組：瀏覽器用它算面板數字，
 * 伺服器用它算給 AI 的事實。同一份算法跑在兩邊，所以它一旦算錯，
 * 錯的是「面板顯示的」與「AI 引用的」兩個地方 —— 而且兩邊一致地錯，
 * 使用者無法從任何地方察覺。
 *
 * 因此這裡不驗「有沒有回傳值」，而是用手算得出的固定資料
 * 逐項核對每個數字的定義。算錯了 test 會直接指出差在哪。
 *
 * ── 為什麼用合成資料而不是真實 K 線 ────────────────────────
 * 真實資料的期望值要另外用 Python 算一次，那個過程本身也會錯。
 * 合成資料的每一個數字都能心算驗證，issubset 不會有「兩個都錯但巧合相等」。
 */
'use strict';

const assert = require('assert');
const RM = require('../lib/range-metrics');

let pass = 0, fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

function near(a, b, eps) {
  const e = eps == null ? 1e-6 : eps;
  return Math.abs(a - b) <= e;
}

/* ── 合成資料：10 根，收盤 100..109 ─────────────────────────
 *   收盤 100,101,...,109（等差）
 *   高 = 收盤 + 1，低 = 收盤 - 2，量 = 1000,1200,...,2800
 *
 * 手算期望值（見下方逐項註解）
 */
function makeSeries() {
  const cs = [];
  for (let i = 0; i < 10; i += 1) {
    cs.push({
      t: Date.UTC(2026, 0, 5 + i),   // 2026-01-05 起，逐日
      o: 100 + i,
      h: 101 + i,
      l: 98 + i,
      c: 100 + i,
      v: 1000 + i * 200,
    });
  }
  return cs;
}

console.log('=== 1. 基本規模 ===');
{
  const m = RM.compute(makeSeries());
  ok(m.ok === true, 'ok:true');
  ok(m.bars === 10, 'bars = 10', String(m.bars));
  ok(m.thin === false, '10 根不算樣本偏少（門檻 <=10 以下才算）', 'thin=' + m.thin);

  const v = m.values;
  /* 收盤 100..109，首 100 末 109 → (109-100)/100 = 9% */
  ok(near(v.changePct, 9), '變化率 = (109−100)/100 = 9%', v.changePct + '%');
  ok(near(v.meanClose, 104.5), '收盤均值 = (100+…+109)/10 = 104.5', String(v.meanClose));
  /* 高點取影線：最大 high = 101+9 = 110；低點最小 low = 98+0 = 98 */
  ok(near(v.high, 110), '最高 = 110（影線，非收盤）', String(v.high));
  ok(near(v.low, 98), '最低 = 98（影線，非收盤）', String(v.low));
  /* (110-98)/98 = 12.2449% */
  ok(near(v.rangePct, 12.24, 0.01), '振幅 = (110−98)/98 = 12.24%', v.rangePct + '%');
  ok(near(v.firstClose, 100), '首根收盤 100', String(v.firstClose));
  ok(near(v.lastClose, 109), '末根收盤 109', String(v.lastClose));
}

console.log('\n=== 2. 變異程度（兩個口徑都要對） ===');
{
  const m = RM.compute(makeSeries());
  const v = m.values;
  /* 收盤 100..109 的樣本標準差（n-1）= sqrt(82.5/9) = sqrt(9.16667) = 3.02765
   * 變異係數 CV = 3.02765 / 104.5 * 100 = 2.8973% */
  ok(near(v.priceSdPct, 2.9, 0.01), '價格離散度 CV = 3.03/104.5 = 2.90%', v.priceSdPct + '%');

  /* 日報酬率：每根都 +1/前一根，9 個樣本，變異極小但不為 0 */
  ok(v.volDaily != null && v.volDaily > 0 && v.volDaily < 0.2,
    '日波動率為極小正值（等差序列）', v.volDaily + '%');
  /* 年化 = 日 × sqrt(252) = 日 × 15.8745 */
  ok(near(v.annVol, v.volDaily * Math.sqrt(252), 0.02),
    '年化波動率 = 日波動率 × √252', v.annVol + '%');

  /* 日波動率本身再獨立算一次：
     報酬率 r_i = 1/close_i，i=0..8 → 1/100, 1/101, ..., 1/108
     stdev 應約 0.0291% */
  const rets = [];
  for (let i = 1; i < 10; i += 1) rets.push((i - (i - 1)) / (100 + i - 1) * 100);
  const meanR = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sdR = Math.sqrt(rets.reduce((a, b) => a + (b - meanR) ** 2, 0) / (rets.length - 1));
  ok(near(v.volDaily, sdR, 0.002), '日波動率與獨立重算一致', v.volDaily + ' vs ' + sdR.toFixed(4));
}

console.log('\n=== 3. 真實波幅（含跳空） ===');
{
  /* 刻意造一根跳空：第 5 根（index 4）前收 104，但 high=130 low=99
     → TR = max(130-99, |130-104|, |99-104|) = max(31, 26, 5) = 31 */
  const cs = [
    { t: 1, o: 100, h: 102, l: 99, c: 104, v: 100 },   // 前收 104
    { t: 2, o: 120, h: 130, l: 99, c: 120, v: 100 },   // 跳空
  ];
  const m = RM.compute(cs);
  /* 只有 1 個 TR，平均值即 31 */
  ok(near(m.values.atr, 31), 'ATR 納入跳空：max(31,26,5) = 31', String(m.values.atr));
  ok(near(m.values.atrPct, (31 / 120) * 100, 0.02), 'ATR% = 31/末收 120 = 25.83%', m.values.atrPct + '%');

  /* 對照：若不看跳空、只算高−低，會得到 31 也是巧合；換一組證明差別 */
  const cs2 = [
    { t: 1, o: 100, h: 101, l: 99, c: 100, v: 100 },
    { t: 2, o: 108, h: 109, l: 107, c: 108, v: 100 },  // 開盤跳空 8，但日內振幅只有 2
  ];
  const m2 = RM.compute(cs2);
  /* 只算高−低 = 2；含跳空 = max(2, |109-100|=9, |107-100|=7) = 9 */
  ok(near(m2.values.atr, 9), '跳空 8 元但日內振幅 2 → ATR 取 9（非 2）', String(m2.values.atr));
}

console.log('\n=== 4. 上漲／下跌根數 ===');
{
  const cs = makeSeries();   // 連續 9 次上漲
  const m = RM.compute(cs);
  ok(m.values.upBars === 9, '單調上行 → 上漲 9 根', String(m.values.upBars));
  ok(m.values.downBars === 0, '下跌 0 根', String(m.values.downBars));
  /* 分母是 n-1 而不是 n */
  const upCell = m.metrics.find((x) => x.key === 'upBars');
  ok(upCell.display === '9 / 9', '顯示為 9 / 9（分母 n−1）', upCell.display);

  const flat = [];
  for (let i = 0; i < 5; i += 1) flat.push({ t: i, o: 100, h: 101, l: 99, c: 100, v: 10 });
  const mf = RM.compute(flat);
  ok(mf.values.upBars === 0 && mf.values.downBars === 0, '完全平盤 → 上下各 0 根');
}

console.log('\n=== 5. 量能 ===');
{
  /* 量 1000..2800，均值 = (1000+2800)/2 = 1900 */
  const m = RM.compute(makeSeries());
  ok(m.values.avgVolume === 1900, '平均成交量 = (1000+2800)/2 = 1900', String(m.values.avgVolume));

  /* 前 5 根均值 = (1000+1200+1400+1600+1800)/5 = 1400
     後 5 根均值 = (2000+2200+2400+2600+2800)/5 = 2400
     比值 = 2400/1400 = 1.714 */
  ok(near(m.values.volRatio, 1.714, 0.01), '量能變化 = 2400/1400 = 1.714 倍', String(m.values.volRatio));

  const vCell = m.metrics.find((x) => x.key === 'volRatio');
  ok(vCell.tone === 'up', '量增 → tone=up', vCell.tone);
  ok(vCell.display === '1.71 倍', '顯示為 1.71 倍', vCell.display);

  /* 少於 4 根時算不出「前半／後半」—— 不該硬給一個數 */
  const three = makeSeries().slice(0, 3);
  const m3 = RM.compute(three);
  ok(m3.values.volRatio === null, '少於 4 根不給量能比（避免 1 根對 1 根的無意義值）', String(m3.values.volRatio));
  ok(!m3.metrics.some((x) => x.key === 'volRatio'), '量能比不出現在 metrics 裡');
}

console.log('\n=== 6. 邊界：太少資料 ===');
{
  const zero = RM.compute([]);
  ok(zero.ok === false, '0 根 → ok:false');
  ok(zero.reasonCode === 'TOO_FEW_BARS', 'reasonCode=TOO_FEW_BARS', zero.reasonCode);
  ok(/沒有任何 K 線/.test(zero.reason), '0 根的理由是「沒有任何 K 線」', zero.reason);
  ok(zero.metrics.length === 0, '0 根不產生任何指標（不捏造）');

  const one = RM.compute([{ t: 1, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }]);
  ok(one.ok === false, '1 根 → ok:false');
  ok(/只有 1 根/.test(one.reason), '1 根的理由提到「只有 1 根」', one.reason);
  ok(one.metrics.length === 0, '1 根不產生任何指標');

  const two = RM.compute([
    { t: 1, o: 100, h: 101, l: 99, c: 100, v: 10 },
    { t: 2, o: 102, h: 103, l: 101, c: 102, v: 20 },
  ]);
  ok(two.ok === true, '2 根 → ok:true（剛好能算變化率）');
  ok(two.thin === true, '2 根標記為樣本偏少', 'thin=' + two.thin);
  ok(near(two.values.changePct, 2), '2 根仍能算出變化率 2%', two.values.changePct + '%');
  ok(two.notes.some((n) => /樣本僅 2 根/.test(n)), '有「樣本僅 2 根」的提示', two.notes.join('；'));
  /* 2 根時日波動率只有 1 個報酬率樣本 → stdev 需 n>=2，故必為 null */
  ok(two.values.volDaily === null, '只有 1 個報酬率樣本 → 日波動率為 null（不假裝算得出來）', String(two.values.volDaily));
}

console.log('\n=== 7. 髒資料容錯 ===');
{
  /* 缺 v 的 K 線：量能指標應整項消失，其餘照算 */
  const noVol = makeSeries().map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  const m = RM.compute(noVol);
  ok(m.ok === true, '沒有成交量欄位仍能算價格指標');
  ok(m.values.avgVolume === null, '平均成交量為 null', String(m.values.avgVolume));
  ok(!m.metrics.some((x) => x.key === 'avgVolume'), '平均成交量不出現在 metrics');
  ok(m.notes.some((n) => /沒有成交量欄位/.test(n)), '有「沒有成交量欄位」的說明', m.notes.join('；'));

  /* 混入 null / undefined / 缺欄位的元素：應被過濾而不是讓整支爆掉 */
  const dirty = makeSeries();
  dirty.splice(3, 0, null);
  dirty.splice(5, 0, { t: 9, c: null, h: 1, l: 1 });
  dirty.splice(7, 0, undefined);
  const md = RM.compute(dirty);
  ok(md.ok === true, '含 null 元素仍能計算（過濾後 10 根）', 'bars=' + md.bars);
  ok(md.bars === 10, '被過濾後仍是 10 根', String(md.bars));
}

console.log('\n=== 8. 每格都有定義與單位（面板靠這個顯示） ===');
{
  const m = RM.compute(makeSeries());
  const keys = m.metrics.map((x) => x.key);
  const required = ['bars', 'changePct', 'meanClose', 'high', 'low', 'rangePct',
    'priceSdPct', 'volDaily', 'annVol', 'atr', 'upBars', 'downBars'];
  required.forEach((k) => {
    ok(keys.indexOf(k) >= 0, '計量含 ' + k);
  });

  const noDef = m.metrics.filter((x) => !x.definition);
  ok(noDef.length === 0, '每一格都有計算定義（hover 可讀）', noDef.map((x) => x.key).join(','));
  const noUnit = m.metrics.filter((x) => x.unit == null);
  ok(noUnit.length === 0, '每一格都有單位欄位（可為空字串，但不可 undefined）',
    noUnit.map((x) => x.key).join(','));
  const noDisp = m.metrics.filter((x) => x.display == null || x.display === '');
  ok(noDisp.length === 0, '每一格都有顯示字串', noDisp.map((x) => x.key).join(','));

  /* skip 的期間格必須被濾掉（那是給呼叫端補日期的佔位） */
  ok(keys.indexOf('span') < 0, '內部佔位格 span 不出現在對外 metrics');
}

console.log('\n=== 9. 顯示值與數值一致（避免「算對了但顯示錯」） ===');
{
  const m = RM.compute(makeSeries());
  const byKey = {};
  m.metrics.forEach((x) => { byKey[x.key] = x; });

  ok(byKey.changePct.value === 9, 'changePct.value = 9', String(byKey.changePct.value));
  ok(byKey.changePct.display === '+9%', '正數帶 + 號', byKey.changePct.display);
  ok(byKey.changePct.tone === 'up', '正數 tone=up', byKey.changePct.tone);

  /* 下跌情境：tone 必須是 down，且顯示帶 − 號。
     反轉後序列是 109,108,…,100 —— 分母是**首根 109** 而不是 100，
     所以變化率是 (100−109)/109 = −8.26%，不是 −9%。 */
  const down = makeSeries().slice().reverse().map((b, i) => ({
    t: i, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v,
  }));
  const mDown = RM.compute(down);
  const cDown = mDown.metrics.find((x) => x.key === 'changePct');
  ok(cDown.tone === 'down', '下跌 → tone=down', cDown.tone);
  ok(cDown.display === '-8.26%', '下跌顯示 -8.26%（分母是首根 109）', cDown.display);

  /* 平盤：tone 要是 flat 而不是 up（0% 不是上漲） */
  const flat = [];
  for (let i = 0; i < 5; i += 1) flat.push({ t: i, o: 50, h: 51, l: 49, c: 50, v: 10 });
  const mFlat = RM.compute(flat);
  const cFlat = mFlat.metrics.find((x) => x.key === 'changePct');
  ok(cFlat.tone === 'flat', '0% → tone=flat（不可算成 up）', cFlat.tone);
  ok(cFlat.display === '0%', '平盤顯示 0%', cFlat.display);
}

console.log('\n=== 10. 對外常數與工具 ===');
{
  ok(RM.MIN_BARS === 2, 'MIN_BARS = 2', String(RM.MIN_BARS));
  ok(RM.MIN_RELIABLE === 10, 'MIN_RELIABLE = 10', String(RM.MIN_RELIABLE));
  ok(RM.TRADING_DAYS === 252, 'TRADING_DAYS = 252', String(RM.TRADING_DAYS));

  /* stdev 是樣本標準差（n−1）。用 [2,4,4,4,5,5,7,9] 驗：
     均值 5，離差平方和 = 9+1+1+1+0+0+4+16 = 32
     母體（n）= 4 → sd 2；樣本（n−1=7）= 32/7 = 4.5714 → sd 2.1381 */
  const sd = RM.stdev([2, 4, 4, 4, 5, 5, 7, 9]);
  ok(near(sd, Math.sqrt(32 / 7), 1e-9), 'stdev 除以 n−1（樣本標準差）', sd.toFixed(6));
  ok(RM.stdev([5]) === null, '單點 → stdev 回 null');
  ok(RM.mean([1, 2, 3, 4]) === 2.5, 'mean([1,2,3,4]) = 2.5');
  ok(RM.mean([]) === null, 'mean([]) = null');
}

console.log('\n=== 11. 雙棲契約（同一份程式碼必須能被兩邊載入） ===');
{
  /* 這一段防的是「伺服器 require 得到、瀏覽器卻拿不到」。
     實務上最容易壞的是誤加了 ES6 語法（箭頭函式、const），
     舊瀏覽器直接 SyntaxError，整個檔案都不執行。
     這裡用 Function 沙箱模擬「沒有 module、只有 window」的環境。 */
  const fs = require('fs');
  const src = fs.readFileSync(require.resolve('../lib/range-metrics.js'), 'utf8');
  const sandboxWindow = {};
  /* eslint-disable no-new-func */
  const run = new Function('window', 'module', 'exports', src);
  run(sandboxWindow, undefined, undefined);
  ok(!!sandboxWindow.RangeMetrics, '在只有 window 的環境下掛上 window.RangeMetrics');
  ok(typeof sandboxWindow.RangeMetrics.compute === 'function', '瀏覽器端能拿到 compute');
  ok(sandboxWindow.RangeMetrics.MIN_BARS === RM.MIN_BARS, '兩端常數一致');

  /* 檔案內不應有 ES6 的 const/let/arrow —— 前端零依賴 ES5 是專案慣例 */
  const es6 = [];
  if (/\bconst\s/.test(src)) es6.push('const');
  if (/\blet\s/.test(src)) es6.push('let');
  if (/=>/.test(src)) es6.push('arrow');
  if (/`/.test(src)) es6.push('template-literal');
  ok(es6.length === 0, '前端部分無 ES6 語法（維持零依賴 ES5）', es6.join(','));
}

console.log('\n' + '─'.repeat(58));
console.log(`計量參數單元測試：${pass} 通過 / ${fail} 失敗`);
if (fail) {
  console.log('失敗項目：');
  failures.forEach((f) => console.log('  · ' + f));
  process.exit(1);
}
