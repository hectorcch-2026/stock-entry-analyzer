/**
 * 全歷史迷你導覽條（Range Navigator）
 * =====================================
 * 回饋：使用者要「可以左右拖拉」的時間區間控制。
 *
 * ── 為什麼需要它 ────────────────────────────────────────────
 * 既有的縮放（滾輪／＋－／拖曳平移）是**局部**操作：你只能相對於
 * 「目前看到的那一段」調整。當你縮到 137/250 根、又往左平移過，
 * 你已經不知道自己在整段歷史的哪個位置 —— 只能靠 #zoomLabel 的
 * 「第 58–194 根」自己換算。
 *
 * 迷你導覽條補的正是這件事：把**全部**歷史壓成一條縮圖，
 * 上面畫出「現在看的是哪一段」，而且可以直接拖。
 * 這是專業看盤軟體的標準配置（TradingView／AASTOCKS 都有）。
 *
 * ── 設計決策 ────────────────────────────────────────────────
 * ① 純 canvas、純 ES5
 *    專案規範是零新依賴。一支 <canvas> 畫 250 根收盤價的折線，
 *    程式碼不到 40 行，不值得引入圖表庫。
 *
 * ② 三種拖曳，都要有
 *    · 抓手把（左右）→ 改變 viewCount（縮放）
 *    · 抓帶狀中間   → 平移（viewStart 變、viewCount 不變）
 *    · 點空白處     → 把該位置置中
 *    只做「拖中間」的話使用者無法用滑鼠縮放；
 *    只做「抓手把」的話平移仍然得回主圖拖。兩種都要才順手。
 *
 * ③ 手把的命中區域要比看起來寬
 *    視覺上手把是 6px 的窄條，但命中區放到 14px。
 *    6px 的目標對滑鼠太苛刻 —— 這種「差幾個 px 就抓不到」的手感
 *    問題，使用者不會回報，只會覺得難用然後放棄。
 *
 * ④ 手機完全不顯示
 *    專案硬性約束：≤820px 手機版視覺必須完全不變。
 *    所以 CSS 直接 display:none，連 DOM 都不建立繪製。
 *    JS 這邊也守衛：如果 canvas 的 offsetWidth 是 0 就直接 return，
 *    避免在隱藏容器上做無意義的繪製。
 *
 * ── 與主圖的同步契約 ────────────────────────────────────────
 * 只透過兩個既有的東西溝通：
 *   · 讀：SA.chartNav 由 app.js 在 drawChart 之後呼叫 update(geom, viewStart, viewCount)
 *   · 寫：使用者拖曳時呼叫 onChange(start, count)，app.js 收到後
 *         寫進 state.view 並 drawChart()
 *
 * 不直接碰 state，也不直接畫主圖 —— 單向資料流，避免兩邊互相覆寫
 * 造成拖曳時抖動（兩邊都在設定 viewStart，誰最後寫誰贏，順序不保證）。
 */
(function () {
  'use strict';

  var HANDLE_HIT = 7;      /* px：手把命中半寬（視覺只有 3px 半寬） */
  var MIN_BAND_PX = 8;     /* px：帶狀最小可抓寬度，避免縮到抓不到 */
  var PAD_L = 0;
  var PAD_R = 0;

  var cv = null;
  var ctx = null;
  var state = {
    full: null,        /* 全部序列 [{t,o,h,l,c,v}, …] */
    viewStart: 0,
    viewCount: 0,
    total: 0,
    cssW: 0,
    cssH: 0,
    dpr: 1,
    dragging: null,    /* 'left' | 'right' | 'band' | null */
    dragAnchorX: 0,
    dragAnchorStart: 0,
    dragAnchorCount: 0,
    onChange: null,
    hover: false
  };

  /* ── 幾何：把 bar 索引 ↔ x 像素互相換算 ──────────────────── */
  function plotW() { return Math.max(1, state.cssW - PAD_L - PAD_R); }

  function xOfIndex(i) {
    if (!state.total) return PAD_L;
    /* 用 (total-1) 而非 total：最後一根要貼齊右緣，不是懸空半格 */
    return PAD_L + (state.total <= 1 ? 0 : (i / (state.total - 1)) * plotW());
  }

  function indexOfX(x) {
    var t = (x - PAD_L) / plotW();
    if (t < 0) t = 0;
    if (t > 1) t = 1;
    return Math.round(t * Math.max(0, state.total - 1));
  }

  /* 帶狀目前的左右像素邊界 */
  function bandRect() {
    var a = xOfIndex(state.viewStart);
    /* 右緣用「最後一根的索引」算，並保證至少 MIN_BAND_PX 寬，
       否則縮到 1 根時帶狀會退化成 1 個像素，抓不到也看不到。 */
    var last = Math.min(state.total - 1, state.viewStart + state.viewCount - 1);
    var b = xOfIndex(last);
    if (b - a < MIN_BAND_PX) b = a + MIN_BAND_PX;
    return { x0: a, x1: b };
  }

  /* ── 繪製 ────────────────────────────────────────────────── */
  function draw() {
    if (!ctx || !state.cssW) return;

    var W = state.cssW, H = state.cssH;
    ctx.clearRect(0, 0, W, H);

    var full = state.full;
    if (!full || full.length < 2) return;

    /* ① 全歷史收盤折線（當作縮圖底圖） */
    var hi = -Infinity, lo = Infinity;
    var i, c;
    for (i = 0; i < full.length; i++) {
      c = full[i].c;
      if (!isFinite(c)) continue;
      if (c > hi) hi = c;
      if (c < lo) lo = c;
    }
    if (!isFinite(hi) || !isFinite(lo) || hi === lo) { hi = lo + 1; }

    var top = 3, bot = H - 3;
    function yOf(price) {
      return bot - ((price - lo) / (hi - lo)) * (bot - top);
    }

    ctx.beginPath();
    var started = false;
    for (i = 0; i < full.length; i++) {
      c = full[i].c;
      if (!isFinite(c)) continue;
      var px = xOfIndex(i), py = yOf(c);
      if (!started) { ctx.moveTo(px, py); started = true; }
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = 'rgba(16,24,40,.34)';
    ctx.lineWidth = 1;
    ctx.stroke();

    /* ② 帶狀外區域壓暗：讓「沒在看的部分」退到背景 */
    var br = bandRect();
    ctx.fillStyle = 'rgba(16,24,40,.13)';
    ctx.fillRect(PAD_L, 0, br.x0 - PAD_L, H);
    ctx.fillRect(br.x1, 0, PAD_L + plotW() - br.x1, H);

    /* ③ 帶狀本身 */
    var bw = br.x1 - br.x0;
    ctx.fillStyle = 'rgba(47,111,237,.10)';
    ctx.fillRect(br.x0, 0, bw, H);
    ctx.strokeStyle = 'rgba(47,111,237,.55)';
    ctx.lineWidth = 1;
    ctx.strokeRect(br.x0 + 0.5, 0.5, bw - 1, H - 1);

    /* ④ 兩個手把（視覺 6px，命中區另由 hitTest 放寬） */
    ctx.fillStyle = 'rgba(47,111,237,.85)';
    ctx.fillRect(br.x0, 0, 3, H);
    ctx.fillRect(br.x1 - 3, 0, 3, H);

    /* 手把小握把紋路：三條短橫線，暗示「可以拖」 */
    ctx.strokeStyle = 'rgba(255,255,255,.85)';
    ctx.lineWidth = 1;
    for (var k = -1; k <= 1; k++) {
      var gy = H / 2 + k * 3;
      ctx.beginPath();
      ctx.moveTo(br.x0 + 0.5, gy);
      ctx.lineTo(br.x0 + 2.5, gy);
      ctx.moveTo(br.x1 - 2.5, gy);
      ctx.lineTo(br.x1 - 0.5, gy);
      ctx.stroke();
    }
  }

  /* ── 命中測試 ────────────────────────────────────────────── */
  function hitTest(x) {
    var br = bandRect();
    if (Math.abs(x - br.x0) <= HANDLE_HIT) return 'left';
    if (Math.abs(x - br.x1) <= HANDLE_HIT) return 'right';
    if (x > br.x0 + HANDLE_HIT && x < br.x1 - HANDLE_HIT) return 'band';
    return null;
  }

  /* ── 尺寸同步 ────────────────────────────────────────────── */
  function resize() {
    if (!cv) return;
    var rect = cv.getBoundingClientRect();
    var w = Math.round(rect.width);
    var h = Math.round(rect.height);
    /* 隱藏（手機）時寬度是 0 —— 直接跳過，不要在 0×0 上畫東西 */
    if (!w || !h) { state.cssW = 0; state.cssH = 0; return; }

    var dpr = window.devicePixelRatio || 1;
    state.cssW = w;
    state.cssH = h;
    state.dpr = dpr;

    var tw = Math.round(w * dpr);
    var th = Math.round(h * dpr);
    if (cv.width !== tw || cv.height !== th) {
      cv.width = tw;
      cv.height = th;
    }
    ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /* ── 對外：更新 ──────────────────────────────────────────── */
  function update(geom, viewStart, viewCount) {
    if (!cv) return;

    /* geom.full 是主圖手上那份完整序列 —— 直接共用，不另外抓資料。
       這樣導覽條與主圖保證是同一份資料，不可能對不上。 */
    var full = geom && geom.full;
    var total = (geom && geom.fullLen) || (full ? full.length : 0);
    if (!full || total < 2) return;

    state.full = full;
    state.total = total;

    /* app.js 傳進來的 viewCount 可能是 null（代表「全部」） */
    state.viewStart = Math.max(0, Math.min(total - 1, viewStart || 0));
    state.viewCount = viewCount == null
      ? total
      : Math.max(1, Math.min(total - state.viewStart, viewCount));

    resize();
    if (!state.cssW) return;   /* 手機：寬度 0，不畫 */
    draw();
  }

  /* ── 互動 ────────────────────────────────────────────────── */
  function localX(ev) {
    var rect = cv.getBoundingClientRect();
    return (ev.touches ? ev.touches[0].clientX : ev.clientX) - rect.left;
  }

  function emit(start, count) {
    /* 邊界夾好再往外送，避免呼叫端收到負值或超界 */
    var total = state.total;
    var c = Math.max(1, Math.min(total, Math.round(count)));
    var s = Math.max(0, Math.min(total - c, Math.round(start)));
    state.viewStart = s;
    state.viewCount = c;
    draw();
    if (state.onChange) state.onChange(s, c === total ? null : c);
  }

  function onDown(ev) {
    if (!state.total) return;
    var x = localX(ev);
    var hit = hitTest(x);

    if (!hit) {
      /* 點空白：把該處置中，維持目前縮放級別。
         這是最符合直覺的「跳到這裡」，也是專業軟體的共同行為。 */
      var i = indexOfX(x);
      var half = Math.floor(state.viewCount / 2);
      emit(i - half, state.viewCount);
      ev.preventDefault();
      return;
    }

    state.dragging = hit;
    state.dragAnchorX = x;
    state.dragAnchorStart = state.viewStart;
    state.dragAnchorCount = state.viewCount;
    cv.style.cursor = (hit === 'band') ? 'grabbing' : 'ew-resize';
    ev.preventDefault();
  }

  function onMove(ev) {
    if (!state.total) return;
    var x = localX(ev);

    if (!state.dragging) {
      var hit = hitTest(x);
      cv.style.cursor = !hit ? 'pointer' : (hit === 'band' ? 'grab' : 'ew-resize');
      return;
    }

    /* 把像素位移換算成「幾根 bar」 */
    var perBar = plotW() / Math.max(1, state.total - 1);
    var dBar = (x - state.dragAnchorX) / perBar;

    if (state.dragging === 'band') {
      emit(state.dragAnchorStart + dBar, state.dragAnchorCount);
    } else if (state.dragging === 'left') {
      /* 拖左把手：右緣固定，左緣動。
         用「新左緣 → 舊右緣」算新的 count，並夾住最小值避免翻轉。 */
      var fixedRight = state.dragAnchorStart + state.dragAnchorCount;
      var newStart = state.dragAnchorStart + dBar;
      var minCount = minBars(state.total);
      if (newStart > fixedRight - minCount) newStart = fixedRight - minCount;
      if (newStart < 0) newStart = 0;
      emit(newStart, fixedRight - newStart);
    } else {
      var newRight = state.dragAnchorStart + state.dragAnchorCount + dBar;
      var minC = minBars(state.total);
      if (newRight < state.dragAnchorStart + minC) newRight = state.dragAnchorStart + minC;
      if (newRight > state.total) newRight = state.total;
      emit(state.dragAnchorStart, newRight - state.dragAnchorStart);
    }
    ev.preventDefault();
  }

  function onUp() {
    if (!state.dragging) return;
    state.dragging = null;
    cv.style.cursor = 'pointer';
  }

  /* 最小可見根數：與主圖 minBarsFor 同一個數量級。
     這裡不 import app.js 的函式（它在閉包裡拿不到），
     用一個保守的固定值。反正主圖自己會再夾一次，
     兩邊不一致時以主圖為準（它是最後寫 state 的人）。 */
  function minBars(total) {
    if (total <= 30) return Math.max(2, Math.floor(total / 3));
    return 20;
  }

  /* ── 初始化 ──────────────────────────────────────────────── */
  function init(onChangeCb) {
    cv = document.getElementById('chartNav');
    if (!cv) return false;

    state.onChange = onChangeCb;

    ctx = cv.getContext('2d');
    resize();

    cv.style.cursor = 'pointer';

    /* pointer 事件比 mouse 事件乾淨：一次處理滑鼠與觸控，
       而且 setPointerCapture 讓拖曳滑出畫布也不會中斷。 */
    if (window.PointerEvent) {
      cv.addEventListener('pointerdown', function (ev) {
        try { cv.setPointerCapture(ev.pointerId); } catch (e) { /* 舊瀏覽器 */ }
        onDown(ev);
      });
      cv.addEventListener('pointermove', onMove);
      cv.addEventListener('pointerup', onUp);
      cv.addEventListener('pointercancel', onUp);
    } else {
      cv.addEventListener('mousedown', onDown);
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    }

    window.addEventListener('resize', function () {
      if (!state.full) return;
      resize();
      if (state.cssW) draw();
    });

    return true;
  }

  window.SA = window.SA || {};
  window.SA.chartNav = { init: init, update: update };
})();
