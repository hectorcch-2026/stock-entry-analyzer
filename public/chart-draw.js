/**
 * 手動畫線與標註（ES5，零依賴）
 * ------------------------------------------------------------------
 * WB-20261210-01 · Phase 1 / P0 —— 規格 §4.2、§7（public/chart-draw.js）。
 *
 * ── 為什麼座標存 { time, price } 而不是像素 ──────────────────────
 * 這是整個模組最重要的一條決定。若存像素：
 *   · 使用者縮放 → 線留在原地，但底下的 K 線已經換位置 → 對不上；
 *   · 切換區間 → 線跑到畫面外或擠成一團；
 *   · 換裝置 / 改視窗大小 → 全部失準。
 * 存「時間戳 + 價格」則是**資料座標**，任何時候都能用主圖的
 * geom.xOf()/yOf() 反算回像素。代價是要處理「時間不在序列上」的
 * 情況（假日、停牌）——採最近一根的索引，而不是丟棄。
 *
 * ── 為什麼要獨立模組而不是塞進 app.js ─────────────────────────
 * app.js 已近 10800 行。畫線是自成一格的狀態機（工具切換 → 取點 →
 * 完成 → 選取 → 刪除），有自己的持久化與序列化格式。切出來之後
 * 「時間↔像素」的反算可以在 Node 裡被 unit test 直接驗證
 * （tests/chart-draw-unit.cjs），不必開瀏覽器點像素。
 *
 * ── 與主圖互動的契約（只有三個）────────────────────────────────
 *   1. paint(ctx, geom)  —— 由 app.js 的 drawChart 呼叫，畫在 K 線之上
 *   2. hitTest(geom, x, y) —— 點擊選取
 *   3. 工具模式由 app.js 持有；本模組只回答「這個工具需要幾個點」。
 * 本模組**不註冊任何 canvas 事件**。事件全部由 app.js 分派 ——
 * 因為左鍵同時要服務平移、框選（AI 分析）與畫線，三者必須互斥，
 * 那個仲裁只能有一個地方做。分散註冊必然出現「畫線時圖表也在平移」。
 *
 * ── 絕不回傳 NaN / 絕不拋錯 ─────────────────────────────────────
 * 與 chart-sub.js 同一條紀律：畫線資料來自 localStorage，可能被
 * 使用者手改、被舊版寫壞、或跨版本殘留。任何一筆壞資料都不該讓
 * 整個圖表停擺 —— 一律跳過該筆，其餘照畫。
 */
(function (root) {
  'use strict';

  /* ==================== 常數 ==================== */

  /** 規格 §4.2：預設 5 色 */
  var COLORS = ['#2563eb', '#dc2626', '#16a34a', '#ea580c', '#9333ea'];

  /** 文字註釋上限（規格 §4.2：最多 40 字） */
  var TEXT_MAX = 40;

  /** 每檔最多存幾筆，避免 localStorage 被單一股票撐爆 */
  var MAX_ITEMS = 120;

  /** localStorage 鍵前綴；實際鍵為 DRAW_KEY_PREFIX + symbol */
  var DRAW_KEY_PREFIX = 'sa.chart.drawings.';

  /**
   * 工具定義。
   * points 代表「這個工具需要使用者點幾個點」：
   *   1 = 水平線（點一下就成）
   *   2 = 趨勢線 / 矩形（起點 + 終點）
   *   3 = 平行線（基準線兩點 + 決定間距的第三點）
   */
  var TOOLS = [
    { id: 'cursor', label: '游標', points: 0, icon: '↖' },
    { id: 'hline', label: '水平線', points: 1, icon: '─' },
    { id: 'trend', label: '趨勢線', points: 2, icon: '╱' },
    { id: 'parallel', label: '平行線', points: 3, icon: '⫽' },
    { id: 'rect', label: '矩形', points: 2, icon: '▭' },
    { id: 'text', label: '文字', points: 1, icon: 'T' }
  ];

  var TOOL_BY_ID = {};
  (function () {
    for (var i = 0; i < TOOLS.length; i++) TOOL_BY_ID[TOOLS[i].id] = TOOLS[i];
  }());

  /* ==================== 小工具 ==================== */

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function clamp(v, lo, hi) {
    if (!isNum(v)) return lo;
    return v < lo ? lo : (v > hi ? hi : v);
  }

  /** localStorage 一律包 try/catch：隱私模式下存取會直接拋錯 */
  function lsGet(key) {
    try {
      if (typeof localStorage === 'undefined') return null;
      return localStorage.getItem(key);
    } catch (e) { return null; }
  }

  function lsSet(key, val) {
    try {
      if (typeof localStorage === 'undefined') return false;
      localStorage.setItem(key, val);
      return true;
    } catch (e) { return false; }
  }

  function lsDel(key) {
    try {
      if (typeof localStorage === 'undefined') return false;
      localStorage.removeItem(key);
      return true;
    } catch (e) { return false; }
  }

  /**
   * 從 K 線陣列取某一根的「時間」。支援 bar.t / bar.time
   * 與 Date 物件、秒級時間戳（乘 1000）。
   */
  function barTime(bar) {
    if (!bar) return null;
    var t = bar.t;
    if (t === undefined || t === null) t = bar.time;
    if (t === undefined || t === null) return null;
    if (t instanceof Date) return t.getTime();
    var n = typeof t === 'number' ? t : Date.parse(t);
    if (!isFinite(n)) return null;
    /* 秒級（10 位）轉毫秒。1e12 約等於 2001 年，當作分界。 */
    return n < 1e12 ? n * 1000 : n;
  }

  /* ==================== 座標反算（核心） ==================== */

  /**
   * 資料座標 → 畫布像素。
   *
   * geom 由主圖提供，契約與 chart-sub.js 相同：
   *   geom.xOf(i)  第 i 根的 x
   *   geom.yOf(p)  價格 p 的 y
   *   geom.full    完整 K 線序列（由舊到新）
   *   geom.fullLen 序列長度
   *
   * 回傳 null 代表「這個點算不出來」——呼叫端要跳過，不要畫。
   * 這比畫在 (0,0) 誠實：畫在角落會讓使用者以為線跑到那裡去了。
   */
  function toPixel(geom, pt) {
    if (!geom || !pt) return null;
    if (!isNum(pt.price)) return null;
    var idx = indexOfTime(geom, pt.time);
    if (idx < 0) return null;
    var x, y;
    try {
      x = geom.xOf(idx);
      y = geom.yOf(pt.price);
    } catch (e) {
      return null;
    }
    if (!isNum(x) || !isNum(y)) return null;
    return { x: x, y: y, index: idx };
  }

  /**
   * 像素 → 資料座標。
   *
   * 這是 toPixel 的反函式，也是使用者「點一下」時真正寫入的內容。
   * 價格用 geom 現成的反算（主圖把 yOf 做成閉包，這裡用等比推回），
   * 時間則取最近的一根 —— 使用者點在兩根 K 線之間時，
   * 「最近的一根」比「拒絕」更符合直覺（專業軟體也這樣做）。
   *
   * 若 geom 有提供 yInv（主圖可選提供），優先使用；沒有就用
   * lo/hi 與 plotT/plotH 推回 —— 這兩組欄位是 v1.0.x 以來就有的，
   * 不新增契約。
   */
  function toData(geom, x, y) {
    if (!geom) return null;
    if (!isNum(x) || !isNum(y)) return null;
    var idx = indexPathX(geom, x);
    if (idx < 0) return null;
    var price = priceOfY(geom, y);
    if (!isNum(price)) return null;
    var t = timeOfIndex(geom, idx);
    if (t === null) return null;
    return { time: t, price: price - 0, index: idx };
  }

  /** 像素 x → 索引（就近取整，夾回可視範圍） */
  function indexPathX(geom, x) {
    var full = geom.full;
    if (!full || !full.length) return -1;
    var s = isNum(geom.viewStart) ? geom.viewStart : 0;
    var c = isNum(geom.viewCount) && geom.viewCount > 0 ? geom.viewCount : full.length;
    var e = Math.min(s + c - 1, full.length - 1);
    if (e < s) return -1;
    /* 先試 geom 有沒有 indexAtX（未提供時的退路） */
    if (typeof geom.indexAtX === 'function') {
      var got = geom.indexAtX(x);
      if (isNum(got)) return clamp(Math.round(got), s, e);
    }
    var x0, x1;
    try {
      x0 = geom.xOf(s); x1 = geom.xOf(e);
    } catch (err) { return -1; }
    if (!isNum(x0) || !isNum(x1)) return -1;
    if (x1 === x0) return s;
    var frac = (x - x0) / (x1 - x0);
    return clamp(Math.round(s + frac * (e - s)), s, e);
  }

  /** 像素 y → 價格 */
  function priceOfY(geom, y) {
    if (typeof geom.yInv === 'function') {
      var p = geom.yInv(y);
      if (isNum(p)) return p;
    }
    /* 用 lo/hi 與實際繪圖區推回。plotT / plotH 是主圖既有欄位。 */
    var lo = geom.lo, hi = geom.hi;
    var t = geom.padT, h = geom.plotH;
    if (!isNum(lo) || !isNum(hi) || !isNum(t) || !isNum(h) || h <= 0) return null;
    if (hi === lo) return lo;
    var frac = clamp((y - t) / h, 0, 1);
    return hi - frac * (hi - lo);
  }

  /** 索引 → 時間 */
  function timeOfIndex(geom, idx) {
    var full = geom.full;
    if (!full || idx < 0 || idx >= full.length) return null;
    return barTime(full[idx]);
  }

  /** 時間 → 索引。找不到就取最近的一根（不丟棄）。 */
  function indexOfTime(geom, time) {
    var full = geom.full;
    if (!full || !full.length) return -1;
    if (!isNum(time)) return -1;
    var best = -1, bestD = Infinity;
    for (var i = 0; i < full.length; i++) {
      var t = barTime(full[i]);
      if (!isNum(t)) continue;
      var d = Math.abs(t - time);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  /* ==================== 序列化 ==================== */

  /**
   * 正規化單一畫線物件。
   *
   * 為什麼要這麼防：資料來自 localStorage，可能是舊版格式、被手改、
   * 或跨版本殘留。這裡把「認得的形狀」留下、其餘整筆丟掉，
   * 而不是讓一個壞欄位在繪製時炸掉整個圖表。
   */
  function normalizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var tool = TOOL_BY_ID[raw.tool];
    if (!tool || tool.points === 0) return null;

    var pts = [];
    var src = raw.points;
    if (!src || !src.length) return null;
    for (var i = 0; i < src.length; i++) {
      var p = src[i];
      if (!p || !isNum(p.time) || !isNum(p.price)) return null;
      pts.push({ time: p.time, price: p.price });
    }
    if (pts.length < tool.points) return null;

    var color = raw.color;
    if (typeof color !== 'string' || COLORS.indexOf(color) < 0) color = COLORS[0];

    var item = {
      id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
      tool: raw.tool,
      points: pts.slice(0, tool.points),
      color: color
    };
    if (raw.tool === 'text') {
      var txt = typeof raw.text === 'string' ? raw.text : '';
      /* 規格：最多 40 字。超過就截，不報錯。 */
      item.text = txt.length > TEXT_MAX ? txt.slice(0, TEXT_MAX) : txt;
    }
    /* 趨勢線可選「向右延伸」 */
    if (raw.tool === 'trend') item.extend = !!raw.extend;
    return item;
  }

  var idSeq = 0;
  function newId() {
    idSeq++;
    return 'd' + Date.now().toString(36) + '_' + idSeq;
  }

  /** 讀出某檔的全部畫線（一定回傳陣列，絕不 null） */
  function load(symbol) {
    var key = DRAW_KEY_PREFIX + String(symbol || '');
    var raw = lsGet(key);
    if (!raw) return [];
    var parsed;
    try { parsed = JSON.parse(raw); } catch (e) { return []; }
    if (!parsed || !parsed.length) return [];
    var out = [];
    for (var i = 0; i < parsed.length; i++) {
      var it = normalizeItem(parsed[i]);
      if (it) out.push(it);
      if (out.length >= MAX_ITEMS) break;
    }
    return out;
  }

  /** 寫回某檔的畫線 */
  function save(symbol, items) {
    var key = DRAW_KEY_PREFIX + String(symbol || '');
    var list = (items || []).slice(0, MAX_ITEMS);
    if (!list.length) { lsDel(key); return true; }
    try {
      return lsSet(key, JSON.stringify(list));
    } catch (e) { return false; }
  }

  /* ==================== 幾何：把畫線變成可繪製的線段 ==================== */

  /**
   * 產生一條畫線的「畫面幾何」。
   *
   * 回傳 { kind, color, segments:[{x0,y0,x1,y1}], points:[{x,y}], text, textAt }
   * 呼叫端（app.js）只負責照著 stroke，不自己算座標 ——
   * 這樣畫線的數學只需要在這裡正確一次。
   */
  function geometry(geom, item) {
    if (!geom || !item) return null;
    var t = item.tool;

    if (t === 'hline') {
      var hp = toPixel(geom, item.points[0]);
      if (!hp) return null;
      return {
        kind: 'hline', color: item.color,
        segments: [{ x0: geom.padL, y0: hp.y, x1: geom.padL + geom.plotW, y1: hp.y }],
        points: [], price: geom ? item.points[0].price : null
      };
    }

    if (t === 'trend') {
      var a = toPixel(geom, item.points[0]);
      var b = toPixel(geom, item.points[1]);
      if (!a || !b) return null;
      var seg = { x0: a.x, y0: a.y, x1: b.x, y1: b.y };
      if (item.extend && b.x !== a.x) {
        /* 延伸到右緣：按斜率外推到 plotL+plotW */
        var right = geom.padL + geom.plotW;
        var k = (b.y - a.y) / (b.x - a.x);
        seg.x1 = right;
        seg.y1 = b.y + k * (right - b.x);
      }
      return { kind: 'trend', color: item.color, segments: [seg], points: [] };
    }

    if (t === 'parallel') {
      var p0 = toPixel(geom, item.points[0]);
      var p1 = toPixel(geom, item.points[1]);
      var p2 = item.points[2] ? toPixel(geom, item.points[2]) : null;
      if (!p0 || !p1 || !p2) return null;
      if (p1.x === p0.x) return null;
      /* 第三點決定「平行線要穿過哪裡」：算出它到基準線的垂直位移 */
      var slope = (p1.y - p0.y) / (p1.x - p0.x);
      var baseYatX2 = p0.y + slope * (p2.x - p0.x);
      var off = p2.y - baseYatX2;
      var xL = geom.padL, xR = geom.padL + geom.plotW;
      return {
        kind: 'parallel', color: item.color,
        segments: [
          { x0: p0.x, y0: p0.y, x1: p1.x, y1: p1.y },
          { x0: xL, y0: p0.y + slope * (xL - p0.x) + off, x1: xR, y1: p0.y + slope * (xR - p0.x) + off }
        ],
        points: []
      };
    }

    if (t === 'rect') {
      var r0 = toPixel(geom, item.points[0]);
      var r1 = toPixel(geom, item.points[1]);
      if (!r0 || !r1) return null;
      return {
        kind: 'rect', color: item.color,
        segments: [],
        rect: {
          x: Math.min(r0.x, r1.x), y: Math.min(r0.y, r1.y),
          w: Math.abs(r1.x - r0.x), h: Math.abs(r1.y - r0.y)
        },
        points: []
      };
    }

    if (t === 'text') {
      var tp = toPixel(geom, item.points[0]);
      if (!tp) return null;
      return {
        kind: 'text', color: item.color,
        segments: [],
        points: [{ x: tp.x, y: tp.y }],
        text: item.text || ''
      };
    }

    return null;
  }

  /** 把一筆畫線繪到 ctx 上。geom 由主圖提供。 */
  function paintOne(ctx, geom, item, opts) {
    var g = geometry(geom, item);
    if (!g) return false;
    var sel = opts && opts.selectedId === item.id;
    var lw = sel ? 2.5 : 1.5;

    ctx.save();
    ctx.strokeStyle = g.color || COLORS[0];
    ctx.fillStyle = g.color || COLORS[0];
    ctx.lineWidth = lw;
    if (sel) {
      ctx.shadowColor = g.color || COLORS[0];
      ctx.shadowBlur = 6;
    }

    if (g.kind === 'rect' && g.rect) {
      /* 矩形用半透明填色，否則整片實心會蓋住 K 線 */
      ctx.globalAlpha = 0.14;
      ctx.fillRect(g.rect.x, g.rect.y, g.rect.w, g.rect.h);
      ctx.globalAlpha = 1;
      ctx.strokeRect(g.rect.x, g.rect.y, g.rect.w, g.rect.h);
    } else if (g.kind === 'text') {
      var pt = g.points[0];
      ctx.font = '12px system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx.textBaseline = 'bottom';
      /* 文字加底，避免壓在 K 線上讀不清 */
      var tw = ctx.measureText(g.text).width;
      ctx.globalAlpha = 0.82;
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.fillRect(pt.x - 2, pt.y - 16, tw + 6, 17);
      ctx.globalAlpha = 1;
      ctx.fillStyle = g.color || COLORS[0];
      ctx.fillText(g.text, pt.x, pt.y);
    } else {
      for (var i = 0; i < g.segments.length; i++) {
        var s = g.segments[i];
        ctx.beginPath();
        ctx.moveTo(s.x0, s.y0);
        ctx.lineTo(s.x1, s.y1);
        ctx.stroke();
      }
      /* 水平線在右側標價格（規格 §4.2） */
      if (g.kind === 'hline' && isNum(g.price)) {
        var label = fmtPrice(g.price);
        ctx.font = '11px system-ui, -apple-system, "Segoe UI", sans-serif';
        ctx.textBaseline = 'middle';
        var w = ctx.measureText(label).width + 8;
        var lx = Math.min(geom.padL + geom.plotW - w, geom.padL + geom.plotW);
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = g.color || COLORS[0];
        ctx.fillRect(lx, g.segments[0].y0 - 8, w, 16);
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#fff';
        ctx.fillText(label, lx + 4, g.segments[0].y0);
      }
    }
    ctx.restore();
    return true;
  }

  function fmtPrice(p) {
    if (!isNum(p)) return '';
    var a = Math.abs(p);
    if (a >= 1000) return p.toFixed(1);
    if (a >= 10) return p.toFixed(2);
    return p.toFixed(3);
  }

  /** 一次畫完某檔的所有畫線（app.js 在 drawChart 尾端呼叫） */
  function paint(ctx, geom, items, opts) {
    if (!ctx || !geom || !items || !items.length) return 0;
    var n = 0;
    for (var i = 0; i < items.length; i++) {
      if (paintOne(ctx, geom, items[i], opts)) n++;
    }
    return n;
  }

  /* ==================== 命中測試（選取） ==================== */

  /** 點到哪一筆？回傳索引，-1 表示沒中。 */
  function hitTest(geom, items, x, y, tol) {
    if (!geom || !items || !items.length) return -1;
    if (!isNum(x) || !isNum(y)) return -1;
    var T = isNum(tol) ? tol : 6;
    /* 由後往前：後畫的在上層，優先被選中 */
    for (var i = items.length - 1; i >= 0; i--) {
      var g = geometry(geom, items[i]);
      if (!g) continue;
      if (g.kind === 'rect' && g.rect) {
        var r = g.rect;
        /* 命中「邊」比命中「面」更合理：框內常常是使用者想看的地方 */
        var onEdge =
          (Math.abs(x - r.x) <= T && y >= r.y - T && y <= r.y + r.h + T) ||
          (Math.abs(x - (r.x + r.w)) <= T && y >= r.y - T && y <= r.y + r.h + T) ||
          (Math.abs(y - r.y) <= T && x >= r.x - T && x <= r.x + r.w + T) ||
          (Math.abs(y - (r.y + r.h)) <= T && x >= r.x - T && x <= r.x + r.w + T);
        if (onEdge) return i;
        continue;
      }
      if (g.kind === 'text') {
        var tp = g.points[0];
        if (Math.abs(x - tp.x) <= 40 && Math.abs(y - tp.y) <= 12) return i;
        continue;
      }
      for (var s = 0; s < g.segments.length; s++) {
        if (distToSeg(x, y, g.segments[s]) <= T) return i;
      }
    }
    return -1;
  }

  function distToSeg(px, py, s) {
    var dx = s.x1 - s.x0, dy = s.y1 - s.y0;
    var len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.sqrt((px - s.x0) * (px - s.x0) + (py - s.y0) * (py - s.y0));
    var t = ((px - s.x0) * dx + (py - s.y0) * dy) / len2;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    var cx = s.x0 + t * dx, cy = s.y0 + t * dy;
    return Math.sqrt((px - cx) * (px - cx) + (py - cy) * (py - cy));
  }

  /* ==================== 對外 ==================== */

  var ChartDraw = {
    COLORS: COLORS,
    TOOLS: TOOLS,
    TOOL_BY_ID: TOOL_BY_ID,
    TEXT_MAX: TEXT_MAX,
    MAX_ITEMS: MAX_ITEMS,
    DRAW_KEY_PREFIX: DRAW_KEY_PREFIX,

    tool: function (id) { return TOOL_BY_ID[id] || null; },
    /** 這個工具要幾個點？0 = 游標（不畫） */
    pointsNeeded: function (id) {
      var t = TOOL_BY_ID[id];
      return t ? t.points : 0;
    },

    normalizeItem: normalizeItem,
    normalizeItems: function (arr) {
      var out = [];
      if (!arr || !arr.length) return out;
      for (var i = 0; i < arr.length; i++) {
        var it = normalizeItem(arr[i]);
        if (it) out.push(it);
        if (out.length >= MAX_ITEMS) break;
      }
      return out;
    },

    load: load,
    save: save,
    clear: function (symbol) { return lsDel(DRAW_KEY_PREFIX + String(symbol || '')); },

    toPixel: toPixel,
    toData: toData,
    indexPathX: indexPathX,
    priceOfY: priceOfY,
    indexOfTime: indexOfTime,
    barTime: barTime,

    geometry: geometry,
    paint: paint,
    paintOne: paintOne,
    hitTest: hitTest,
    distToSeg: distToSeg,
    fmtPrice: fmtPrice,
    newId: newId
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = ChartDraw;
  if (root) root.ChartDraw = ChartDraw;
}(typeof window !== 'undefined' ? window : this));
