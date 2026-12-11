/*
 * tests/chart-draw-unit.cjs
 * ------------------------------------------------------------------
 * WB-20261210-01 · 規格 §8：驗證「時間↔像素座標反算」與「序列化」。
 *
 * 為什麼這兩件事最需要單測：
 *   1. 座標反算是畫線功能的**唯一**正確性來源。存錯座標不會報錯，
 *      只會在縮放後慢慢偏掉 —— 這種 bug 到使用者手上已經是「畫的線
 *      不準」，而開發時看起來完全正常。
 *   2. 序列化要能承受壞資料（手改、舊版殘留、跨版本）。這裡刻意餵
 *      一堆畸形輸入，確認「壞的丟掉、好的留著、絕不拋錯」。
 *
 * 全部在 Node 裡跑，不開瀏覽器 —— 用假的 geom 重現主圖的 xOf/yOf，
 * 因為真實契約就是「主圖算好座標，畫線只負責反算」。
 */
'use strict';

const CD = require('../public/chart-draw.js');

let pass = 0, fail = 0;
const fails = [];

function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra !== undefined ? ' — ' + extra : '')); }
  else { fail++; fails.push(name); console.log('  ✗ ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}

function eq(name, a, b) {
  ok(name, a === b, 'got ' + JSON.stringify(a) + ' want ' + JSON.stringify(b));
}

function near(name, a, b, tol) {
  const T = tol === undefined ? 1e-6 : tol;
  ok(name, typeof a === 'number' && Math.abs(a - b) <= T, 'got ' + a + ' want ~' + b);
}

/* ── 假 geom：重現主圖的座標契約 ───────────────────────────────
 * 20 根 K 線，時間每天一根；價格 100..119（與索引同步，方便驗算）。
 * 可視範圍 default 0..19
 *   plotL=0 padT=0 plotW=1000 plotH=500 padR=0
 *   lo=100 hi=120
 *   xOf(i) = (i - viewStart) / (viewCount - 1) * plotW
 *   yOf(p) = (hi - p) / (hi - lo) * plotH
 */
function makeGeom(opts) {
  const o = opts || {};
  const n = o.n === undefined ? 20 : o.n;
  const full = [];
  const base = Date.UTC(2026, 0, 5); // 2026-01-05
  for (let i = 0; i < n; i++) {
    full.push({
      t: base + i * 86400000,
      o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i, v: 1000 + i
    });
  }
  const viewStart = o.viewStart === undefined ? 0 : o.viewStart;
  const viewCount = o.viewCount === undefined ? n : o.viewCount;
  const plotW = o.plotW === undefined ? 1000 : o.plotW;
  const plotH = o.plotH === undefined ? 500 : o.plotH;
  const padL = o.padL === undefined ? 0 : o.padL;
  const padT = o.padT === undefined ? 0 : o.padT;
  const lo = o.lo === undefined ? 100 : o.lo;
  const hi = o.hi === undefined ? 120 : o.hi;

  const geom = {
    full: full,
    fullLen: n,
    viewStart: viewStart,
    viewCount: viewCount,
    plotW: plotW,
    plotH: plotH,
    padL: padL,
    padT: padT,
    padR: 0,
    lo: lo,
    hi: hi,
    xOf: function (i) {
      const e = Math.min(viewStart + viewCount - 1, n - 1);
      if (e === viewStart) return padL;
      return padL + (i - viewStart) / (e - viewStart) * plotW;
    },
    yOf: function (p) { return padT + (hi - p) / (hi - lo) * plotH; }
  };
  return geom;
}

/* ==================== A. 時間 → 索引 ==================== */
console.log('\nA. 時間 → 索引（indexOfTime）');
{
  const g = makeGeom();
  const t5 = g.full[5].t;
  eq('精確命中第 5 根', CD.indexOfTime(g, t5), 5);
  eq('第一根', CD.indexOfTime(g, g.full[0].t), 0);
  eq('最後一根', CD.indexOfTime(g, g.full[19].t), 19);

  /* 落在兩根之間 → 就近，不丟棄 */
  const between = g.full[5].t + 43200000; // +12h
  const got = CD.indexOfTime(g, between);
  ok('兩根中間取最近的一根（不丟棄）', got === 5 || got === 6, 'got ' + got);

  eq('非數字時間 → -1', CD.indexOfTime(g, NaN), -1);
  eq('null 時間 → -1', CD.indexOfTime(g, null), -1);
  eq('空序列 → -1', CD.indexOfTime({ full: [] }, t5), -1);
  eq('沒有 full → -1', CD.indexOfTime({}, t5), -1);
  eq('時間遠早於序列（仍取最近的第 0 根）', CD.indexOfTime(g, g.full[0].t - 86400000 * 100), 0);
  eq('時間遠晚於序列（仍取最近的最後一根）', CD.indexOfTime(g, g.full[19].t + 86400000 * 100), 19);
}

/* ==================== B. barTime 的各種形狀 ==================== */
console.log('\nB. barTime 容錯');
{
  const ms = Date.UTC(2026, 0, 5);
  eq('毫秒時間戳', CD.barTime({ t: ms }), ms);
  eq('秒級時間戳自動 ×1000', CD.barTime({ t: Math.floor(ms / 1000) }), ms);
  eq('bar.time 別名', CD.barTime({ time: ms }), ms);
  eq('Date 物件', CD.barTime({ t: new Date(ms) }), ms);
  eq('ISO 字串', CD.barTime({ t: '2026-01-05T00:00:00.000Z' }), ms);
  eq('缺欄位 → null', CD.barTime({}), null);
  eq('null bar → null', CD.barTime(null), null);
  eq('壞字串 → null', CD.barTime({ t: 'not-a-date' }), null);
}

/* ==================== C. 像素 → 資料座標（寫入用） ==================== */
console.log('\nC. toData：像素 → {time, price}');
{
  const g = makeGeom();
  /* x=0 → 第 0 根；價格 y 對應 hi=120 在 plotT=0 */
  const left = CD.toData(g, 0, 0);
  ok('左上角 = 第 0 根 / 最高價', left && left.index === 0, left && JSON.stringify({ i: left.index, p: left.price }));
  near('左上角價格 = hi', left.price, 120, 1e-6);
  ok('左上角時間 = 第一根', left.time === g.full[0].t, left.time);

  const right = CD.toData(g, 1000, 500);
  ok('右下角 = 最後一根', right && right.index === 19, right && right.index);
  near('右下角價格 = lo', right.price, 100, 1e-6);

  const mid = CD.toData(g, 500, 250);
  near('正中央價格 = 中間價', mid.price, 110, 0.01);
  ok('正中央索引在中段', mid.index >= 9 && mid.index <= 10, mid.index);

  eq('NaN x → null', CD.toData(g, NaN, 10), null);
  eq('NaN y → null', CD.toData(g, 10, NaN), null);
  eq('沒有 geom → null', CD.toData(null, 10, 10), null);
  eq('空序列 → null', CD.toData({ full: [] }, 10, 10), null);
}

/* ==================== D. 資料座標 → 像素（繪製用） ==================== */
console.log('\nD. toPixel：{time, price} → 畫布像素');
{
  const g = makeGeom();
  const p = CD.toPixel(g, { time: g.full[5].t, price: 110 });
  ok('第 5 根算得出像素', !!p, p && JSON.stringify({ x: p.x, y: p.y }));
  near('y(110) = 250（hi=120 lo=100 的一半）', p.y, 250, 1e-6);
  near('x(第5根) 在 0..1000 之間', p.x, 5 / 19 * 1000, 1e-6);

  /* 縮放後同一個資料點必須換算到新的像素位置 —— 這就是「存座標不存像素」的回報 */
  const gZoom = makeGeom({ viewStart: 4, viewCount: 6 });
  const pz = CD.toPixel(gZoom, { time: g.full[5].t, price: 110 });
  ok('縮放後仍算得出像素', !!pz);
  ok('縮放後 x 位置改變（跟著 K 線走）', Math.abs(pz.x - p.x) > 10, 'before ' + p.x.toFixed(1) + ' after ' + pz.x.toFixed(1));
  near('縮放不改變 y（價格軸沒動）', pz.y, p.y, 1e-6);

  eq('非數字價格 → null', CD.toPixel(g, { time: g.full[5].t, price: NaN }), null);
  eq('沒有 points → null', CD.toPixel(g, null), null);
  eq('沒有 geom → null', CD.toPixel(null, { time: 1, price: 1 }), null);
}

/* ==================== E. 序列化：好的留、壞的丟 ==================== */
console.log('\nE. normalizeItem / normalizeItems');
{
  const t0 = Date.UTC(2026, 0, 5), t1 = Date.UTC(2026, 0, 6);

  const h = CD.normalizeItem({ tool: 'hline', points: [{ time: t0, price: 105 }], color: CD.COLORS[1] });
  ok('水平線通過正規化', h && h.tool === 'hline');
  eq('顏色保留', h.color, CD.COLORS[1]);
  ok('自動補 id', typeof h.id === 'string' && h.id.length > 0, h.id);

  const noColor = CD.normalizeItem({ tool: 'hline', points: [{ time: t0, price: 105 }] });
  eq('缺顏色 → 預設第一色', noColor.color, CD.COLORS[0]);

  const badColor = CD.normalizeItem({ tool: 'hline', points: [{ time: t0, price: 105 }], color: 'javascript:alert(1)' });
  eq('非法顏色（XSS 嘗試）→ 退回預設', badColor.color, CD.COLORS[0]);

  eq('未知工具 → null', CD.normalizeItem({ tool: 'hack', points: [{ time: t0, price: 1 }] }), null);
  eq('cursor 不可儲存 → null', CD.normalizeItem({ tool: 'cursor', points: [{ time: t0, price: 1 }] }), null);
  eq('點數不足（趨勢線只給 1 點）→ null',
    CD.normalizeItem({ tool: 'trend', points: [{ time: t0, price: 1 }] }), null);
  eq('點內有 NaN → null',
    CD.normalizeItem({ tool: 'trend', points: [{ time: NaN, price: 1 }, { time: t1, price: 2 }] }), null);
  eq('points 為空 → null', CD.normalizeItem({ tool: 'hline', points: [] }), null);
  eq('null → null', CD.normalizeItem(null), null);
  eq('字串 → null', CD.normalizeItem('hi'), null);

  /* 文字註釋：40 字上限 */
  const longTxt = '一二三四五六七八九十'.repeat(10); // 100 字
  const txt = CD.normalizeItem({ tool: 'text', points: [{ time: t0, price: 1 }], text: longTxt });
  eq('文字截到 40 字', txt.text.length, CD.TEXT_MAX);
  ok('截斷後仍是前 40 字', longTxt.indexOf(txt.text) === 0);

  const shortTxt = CD.normalizeItem({ tool: 'text', points: [{ time: t0, price: 1 }], text: '支撐' });
  eq('短文字不動', shortTxt.text, '支撐');

  const mix = CD.normalizeItems([
    { tool: 'hline', points: [{ time: t0, price: 105 }] },
    { tool: 'hack', points: [{ time: t0, price: 1 }] },
    null,
    { tool: 'trend', points: [{ time: t0, price: 100 }, { time: t1, price: 110 }] }
  ]);
  eq('混雜輸入只留合法的兩筆', mix.length, 2);
  eq('保留的第一筆是水平線', mix[0].tool, 'hline');
  eq('保留的第二筆是趨勢線', mix[1].tool, 'trend');
}

/* ==================== F. localStorage 來回（用假 storage） ==================== */
console.log('\nF. load / save 來回');
{
  /* 在 Node 裡塞一個假 localStorage */
  const store = {};
  global.localStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }
  };

  const t0 = Date.UTC(2026, 0, 5);
  const items = [
    { id: 'a', tool: 'hline', points: [{ time: t0, price: 105 }], color: CD.COLORS[0] },
    { id: 'b', tool: 'rect', points: [{ time: t0, price: 100 }, { time: t0 + 86400000, price: 110 }], color: CD.COLORS[2] }
  ];
  ok('save 成功', CD.save('9988.HK', items) === true);
  ok('鍵名帶 symbol', Object.keys(store).indexOf('sa.chart.drawings.9988.HK') >= 0, Object.keys(store).join(','));

  const back = CD.load('9988.HK');
  eq('讀回兩筆', back.length, 2);
  eq('工具一致', back[0].tool, 'hline');
  eq('價格一致', back[0].points[0].price, 105);
  eq('時間一致', back[0].points[0].time, t0);

  /* 不同 symbol 互不干擾 */
  eq('別的股票是空的', CD.load('0700.HK').length, 0);

  /* 空陣列 = 刪除鍵，不留下 "[]" 這種垃圾 */
  ok('存空陣列會清掉鍵', CD.save('9988.HK', []) === true);
  ok('鍵已移除', !Object.prototype.hasOwnProperty.call(store, 'sa.chart.drawings.9988.HK'));

  /* 壞 JSON 不該拋錯 */
  store['sa.chart.drawings.BAD'] = '{not json';
  eq('壞 JSON → 空陣列（不拋錯）', CD.load('BAD').length, 0);

  store['sa.chart.drawings.MIX'] = JSON.stringify([
    { tool: 'hline', points: [{ time: t0, price: 1 }] },
    { tool: 'nope', points: [] }
  ]);
  eq('存的內容有壞筆 → 只讀回好的', CD.load('MIX').length, 1);

  delete global.localStorage;
  eq('沒有 localStorage 時 load 回空陣列（不拋錯）', CD.load('X').length, 0);
}

/* ==================== G. 幾何：畫線變成線段 ==================== */
console.log('\nG. geometry / hitTest');
{
  const g = makeGeom();
  const t0 = g.full[2].t;

  const hg = CD.geometry(g, { id: 'x', tool: 'hline', points: [{ time: t0, price: 110 }], color: CD.COLORS[0] });
  ok('水平線有幾何', !!hg);
  eq('水平線是一條線段', hg.segments.length, 1);
  eq('水平線橫跨整個繪圖區', hg.segments[0].x0 === g.padL && hg.segments[0].x1 === g.padL + g.plotW, true);
  near('水平線 y 對應價格 110', hg.segments[0].y0, 250, 1e-6);

  const tg = CD.geometry(g, {
    id: 'y', tool: 'trend',
    points: [{ time: g.full[0].t, price: 100 }, { time: g.full[10].t, price: 110 }],
    color: CD.COLORS[1]
  });
  ok('趨勢線有幾何', !!tg);
  eq('趨勢線是一條線段', tg.segments.length, 1);

  const rg = CD.geometry(g, {
    id: 'z', tool: 'rect',
    points: [{ time: g.full[2].t, price: 105 }, { time: g.full[8].t, price: 115 }],
    color: CD.COLORS[2]
  });
  ok('矩形有幾何', !!rg);
  ok('矩形有正寬高', rg.rect.w > 0 && rg.rect.h > 0, rg.rect.w + 'x' + rg.rect.h);

  const zx = CD.geometry(g, { id: 'w', tool: 'trend', points: [{ time: Date.UTC(1990, 0, 1), price: 1 }, { time: t0, price: 2 }], color: CD.COLORS[0] });
  ok('時間不在序列上仍能就近對齊（不丟棄）', !!zx);

  /* 命中測試：點在水平線上 */
  const idx = CD.hitTest(g, [{ id: 'x', tool: 'hline', points: [{ time: t0, price: 110 }], color: CD.COLORS[0] }], 500, 250, 6);
  eq('點在線上 → 命中第 0 筆', idx, 0);
  eq('點在遠處 → 沒中', CD.hitTest(g, [{ id: 'x', tool: 'hline', points: [{ time: t0, price: 110 }], color: CD.COLORS[0] }], 500, 50, 6), -1);
  eq('空清單 → -1', CD.hitTest(g, [], 500, 250, 6), -1);
  eq('NaN 座標 → -1', CD.hitTest(g, [{ id: 'x', tool: 'hline', points: [{ time: t0, price: 110 }] }], NaN, 250, 6), -1);

  near('點到線段距離（垂直）', CD.distToSeg(5, 10, { x0: 0, y0: 10, x1: 100, y1: 10 }), 0, 1e-9);
  near('點到線段距離（端點外）', CD.distToSeg(-3, 10, { x0: 0, y0: 10, x1: 100, y1: 10 }), 3, 1e-9);
}

/* ==================== H. 工具表與上限 ==================== */
console.log('\nH. 工具表');
{
  eq('六個工具（游標＋五種畫線）', CD.TOOLS.length, 6);
  eq('游標需要 0 點', CD.pointsNeeded('cursor'), 0);
  eq('水平線需要 1 點', CD.pointsNeeded('hline'), 1);
  eq('趨勢線需要 2 點', CD.pointsNeeded('trend'), 2);
  eq('平行線需要 3 點', CD.pointsNeeded('parallel'), 3);
  eq('矩形需要 2 點', CD.pointsNeeded('rect'), 2);
  eq('文字需要 1 點', CD.pointsNeeded('text'), 1);
  eq('未知工具需要 0 點', CD.pointsNeeded('nope'), 0);
  eq('五種顏色（規格 §4.2）', CD.COLORS.length, 5);
  ok('每個顏色都是合法 hex', CD.COLORS.every((c) => /^#[0-9a-f]{6}$/i.test(c)), CD.COLORS.join(' '));
  eq('文字上限 40 字', CD.TEXT_MAX, 40);
}

/* ==================== I. 空輸入不拋錯 ==================== */
console.log('\nI. 邊界：絕不拋錯');
{
  const cases = [
    ['paint 空 items', () => CD.paint({}, makeGeom(), [], {})],
    ['paint null ctx', () => CD.paint(null, makeGeom(), [{ tool: 'hline', points: [{ time: 1, price: 1 }] }], {})],
    ['geometry null item', () => CD.geometry(makeGeom(), null)],
    ['hitTest null items', () => CD.hitTest(makeGeom(), null, 1, 1)],
    ['normalizeItems undefined', () => CD.normalizeItems(undefined)],
    ['toData 全 null', () => CD.toData(null, null, null)]
  ];
  let threw = 0;
  cases.forEach(([name, fn]) => {
    try { fn(); } catch (e) { threw++; console.log('  ✗ ' + name + ' 拋錯: ' + e.message); }
  });
  eq('六個邊界呼叫都不拋錯', threw, 0);

  /* geometry 對壞資料要回 null，不是拋錯也不是亂畫 */
  eq('geometry 缺價格 → null', CD.geometry(makeGeom(), { tool: 'hline', points: [{ time: 1, price: NaN }] }), null);
  eq('geometry 未知工具 → null', CD.geometry(makeGeom(), { tool: 'zzz', points: [] }), null);
}

/* ==================== 結果 ==================== */
console.log('\n' + '─'.repeat(64));
console.log('結果：' + pass + ' passed / ' + fail + ' failed');
if (fail) {
  console.log('失敗項目：');
  fails.forEach((f) => console.log('  · ' + f));
  process.exit(1);
}
