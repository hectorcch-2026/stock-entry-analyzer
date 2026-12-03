/* ===================================================
   區域選取分析 — 框選互動 + 浮動面板
   ===================================================

   ── 這個模組取代了什麼 ────────────────────────────────────────
   舊版是「填兩個日期 + 按分析」，分析結果渲染在圖表下方的卡片裡。
   現在是「直接在圖上拖曳框選」，放開後在選取區旁彈出面板。

   為什麼要換：日期輸入要求使用者把「眼睛看到的那段形狀」
   翻譯成兩個日期。圖上看到的區間與輸入的日期之間永遠有落差
   （假日、視窗邊界、他其實只想框那 30 根）。
   框選讓「視覺範圍」就是「分析範圍」，中間沒有換算。

   ── 與既有手勢的衝突，以及怎麼解 ────────────────────────────
   這張圖原本就有：滾輪縮放、拖曳平移、雙指縮放、單指平移、hover。
   框選要吃掉「拖曳」，所以必須重新分配：

     桌面  拖曳 = 框選        Alt/中鍵拖曳 = 平移
     手機  單指拖曳 = 框選    雙指 = 縮放（不變）
     兩者  滾輪／雙指 = 縮放（不變）

   Alt 平移是刻意選的：桌機使用者要平移時按著 Alt，
   這個習慣在 GIS 與設計工具裡很常見；而「只是想平移」的頻率
   遠低於「想框一段」，所以讓框選拿走主要手勢是合理的。

   ── 效能：拖曳期間絕不重繪 canvas ───────────────────────────
   既有 drawChart 一次要 33ms（實測 hover 中位數），
   若在 mousemove 裡呼叫它，拖曳會變成 30fps 的卡頓。

   所以拖曳中的框是「一個 absolute 定位的 div」（#raMarquee），
   只改 left/width 兩個樣式屬性，不動 canvas。
   放開滑鼠才重繪一次，把選取區的底色畫上去。
   這樣滑動永遠跟手，不論資料有幾根。

   ── 計算在哪裡做 ────────────────────────────────────────────
   計量參數由 window.RangeMetrics 算（與伺服器同一份雙棲模組），
   在放開的瞬間同步算出，面板立刻有數字，不必等網路。
   趨勢／支撐壓力／型態這些較重的判讀才打 /api/range-analysis。
   =================================================== */
(function () {
  'use strict';

  var SA = window.SA = window.SA || {};

  /* ---------------- 常數：選取範圍的限制 ---------------- */

  /* 最少 2 根：少於 2 根連變化率都算不出來（沒有前一根可比）。
   * 拖不到 2 根就放開 → 視為誤觸，不彈面板。 */
  var MIN_BARS = 2;

  /* 最多 240 根。上限的理由不是效能（前端算 240 根仍然瞬間），
   * 而是**判讀品質**：超過 240 根時，區間內通常已經歷多個
   * 多空循環，「這段在漲還是在跌」這個問題本身就失去意義。
   * 與其給一個必然失真的答案，不如請使用者縮小範圍。 */
  var MAX_BARS = 240;

  /* 拖曳判定門檻（px）。低於這個距離視為「點擊」而非「拖曳」，
   * 保留原本的 hover／點按看單根資訊的行為。 */
  var DRAG_THRESHOLD = 6;

  /* 面板與選取區的最小間距（px） */
  var PANEL_GAP = 12;
  /* 面板與視窗邊界的安全距離 */
  var VIEWPORT_PAD = 10;

  var state = {
    symbol: null,
    /* 最近一次的有效選取 {i0, i1, count}（完整序列座標） */
    sel: null,
    /* 最近一次的完整結果（供「重試 AI」用） */
    last: null,
    metrics: null,
    running: false,
    aiRunning: false,
    aiDone: false,
    /* 拖曳狀態 */
    drag: null,
    /* 面板是否開啟 */
    open: false,
    /* 這個模組自己的 timer，換標的要能全部取消 */
    timers: [],
  };

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function num(v, d) {
    if (v == null || !isFinite(v)) return '—';
    var p = Math.pow(10, d == null ? 2 : d);
    return String(Math.round(v * p) / p);
  }

  function fmtDate(t) {
    if (!t) return '—';
    var d = new Date(t);
    return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
  }

  function clearTimers() {
    state.timers.forEach(function (id) { clearTimeout(id); });
    state.timers = [];
  }

  function later(fn, ms) {
    var id = setTimeout(fn, ms);
    state.timers.push(id);
    return id;
  }

  /* ---------------- 幾何：索引 ↔ 像素 ---------------- */

  /* 讀 canvas 的幾何契約（app.js 每幀掛在 #priceChart.__geom）。
   *
   * 這裡只讀不寫：任何改動都會與 drawChart 的下一幀衝突。
   * 回 null 表示「圖還沒畫好」，呼叫端必須放棄這次操作而不是猜。 */
  function geom() {
    var cv = $('priceChart');
    var g = cv && cv.__geom;
    if (!g || !g.series || !g.series.length) return null;
    return { cv: cv, g: g };
  }

  /* 游標 x → 可見區間的索引（0-based）。
   * 與 app.js 的 onMove 用同一個公式，否則框選範圍與 hover 會差一根。 */
  function idxAt(g, clientX) {
    var rect = $('priceChart').getBoundingClientRect();
    var x = clientX - rect.left;
    var i = Math.round((x - g.padL - g.slot / 2) / g.slot);
    return Math.max(0, Math.min(g.n - 1, i));
  }

  /* 可見索引 → 完整序列索引。
   * 前端拿到的 candles 是完整序列，可見區間是它的一段切片。
   * 送給伺服器的索引必須是完整序列座標，否則縮放過就會對不上。 */
  function toFull(g, visibleIdx) {
    return (g.viewStart || 0) + visibleIdx;
  }

  /* ---------------- 框選：拖曳 ---------------- */

  function marqueeEl() {
    var el = $('raMarquee');
    if (el) return el;
    el = document.createElement('div');
    el.className = 'ra-marquee';
    el.id = 'raMarquee';
    el.hidden = true;
    /* 掛在 canvas 的父容器（.chart-wrap）內，
       這樣座標系與 canvas 完全一致，不必換算頁面偏移。 */
    var cv = $('priceChart');
    (cv && cv.parentNode ? cv.parentNode : document.body).appendChild(el);
    return el;
  }

  function hintEl() {
    var el = $('raDragHint');
    return el || null;
  }

  /* 把選取區畫成半透明矩形。
   * 用「兩個索引」而不是「兩個像素」當真實來源：
   * 視窗縮放時像素會變，索引不會。
   *
   * marquee 的父容器是 .chart-wrap，而 canvas 也是它的子元素，
   * 兩者左上角相同，所以座標可以直接用（不必扣父容器偏移）。
   * 這一點若搞錯，框會整體偏移 padL 那麼多而看起來「差一格」。
   */
  function paintMarquee(g, i0, i1) {
    var el = marqueeEl();
    if (!el) return;
    var a = Math.min(i0, i1);
    var b = Math.max(i0, i1);

    /* xOf 回的是該根的中心點，所以左右各加減半個 slot。 */
    var x0 = g.xOf(a) - g.slot / 2;
    var x1 = g.xOf(b) + g.slot / 2;

    el.hidden = false;
    el.style.left = Math.max(0, x0) + 'px';
    el.style.width = Math.max(2, x1 - Math.max(0, x0)) + 'px';
    /* 垂直範圍就是繪圖區（不含上下的軸標籤區） */
    el.style.top = g.padT + 'px';
    el.style.height = g.plotH + 'px';
  }

  function showDragHint(text, clientX, clientY) {
    var el = hintEl();
    if (!el) return;
    if (!text) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = text;
    /* 跟著游標，但不超出視窗右緣 */
    var w = el.offsetWidth || 120;
    var left = Math.min(window.innerWidth - w - 8, clientX + 14);
    el.style.left = Math.max(8, left) + 'px';
    el.style.top = Math.max(8, clientY - 34) + 'px';
  }

  function beginDrag(clientX, clientY, ev) {
    var gm = geom();
    if (!gm) return false;

    var g = gm.g;
    var rect = $('priceChart').getBoundingClientRect();
    var x = clientX - rect.left;
    /* 必須在繪圖區內（右側價格軸留白不算） */
    if (x < g.padL - 2 || x > g.padL + g.plotW + 2) return false;

    var i = idxAt(g, clientX);
    state.drag = {
      active: false,        /* 尚未超過門檻 */
      i0: i,
      i1: i,
      x0: clientX,
      y0: clientY,
      moved: false,
      /* 記錄這次是否按著 Alt（Alt = 平移，交給 app.js 處理） */
      alt: !!(ev && (ev.altKey || ev.button === 1)),
    };
    return true;
  }

  function updateDrag(clientX, clientY) {
    var d = state.drag;
    if (!d || d.alt) return;
    var gm = geom();
    if (!gm) return;

    /* 超過門檻才真的進入框選。
     * 沒有這一步，任何一次點擊都會被當成「框了 1 根」而彈面板。 */
    if (!d.active) {
      if (Math.abs(clientX - d.x0) < DRAG_THRESHOLD) return;
      d.active = true;
      $('priceChart').classList.add('is-selecting');
      closePanel();   /* 開始新框選時，先把舊面板收掉 */
    }

    d.i1 = idxAt(gm.g, clientX);
    d.moved = true;

    var a = Math.min(d.i0, d.i1);
    var b = Math.max(d.i0, d.i1);
    var count = b - a + 1;

    /* 超過上限時「吸附」到上限，而不是拒絕。
     * 使用者拖過頭是常態（他只想框一段，手滑出去），
     * 直接擋掉會讓人以為框選壞了。吸附並在提示裡講清楚即可。 */
    var clamped = false;
    if (count > MAX_BARS) {
      if (d.i1 > d.i0) d.i1 = d.i0 + MAX_BARS - 1;
      else d.i1 = d.i0 - MAX_BARS + 1;
      d.i1 = Math.max(0, Math.min(gm.g.n - 1, d.i1));
      clamped = true;
      count = Math.abs(d.i1 - d.i0) + 1;
    }

    paintMarquee(gm.g, d.i0, d.i1);
    showDragHint(
      (clamped ? '已達上限 ' + MAX_BARS + ' 根　·　' : '')
      + count + ' 根'
      + (count < MIN_BARS ? '（太少）' : ''),
      clientX, clientY
    );
  }

  function endDrag() {
    var d = state.drag;
    state.drag = null;
    var cv = $('priceChart');
    if (cv) cv.classList.remove('is-selecting');

    var el = $('raMarquee');
    if (el) el.hidden = true;
    showDragHint('', 0, 0);

    if (!d || d.alt || !d.active) return;   /* 只是點擊，交給既有 hover */

    var a = Math.min(d.i0, d.i1);
    var b = Math.max(d.i0, d.i1);
    var count = b - a + 1;

    if (count < MIN_BARS) {
      setStatus('選取範圍太短（' + count + ' 根），至少要 ' + MIN_BARS
        + ' 根才能計算變化率。請重新拖曳。', 'warn');
      return;
    }

    var gm = geom();
    if (!gm) return;

    var full0 = toFull(gm.g, a);
    var full1 = toFull(gm.g, b);
    selectRange(full0, full1);
  }

  /* ---------------- 序列來源：決定「哪一份資料」與「哪個 range ---------------- */

  /* 這個函式存在的唯一理由是修掉一個嚴重的座標錯誤。
   *
   * 原本前端固定用 range=2y 打 /api/range-analysis，但畫面上畫的是
   * 250 根（1 年）。於是「框第 61–100 根」送給伺服器後，伺服器從
   * 501 根的序列切第 61–100 根 —— 那是**一年前**的同一個位置。
   * 面板照樣有數字、趨勢照樣有方向，只是分析的區間完全不是
   * 使用者框的那一段。這種錯誤沒有任何視覺線索，比當掉更危險。
   *
   * 修法：索引只在本機使用，送給伺服器的是「日期」。日期在
   * 交易日上是一對一的，沒有基準問題；range 只負責讓伺服器
   * 取到「涵蓋這些日期」的足夠資料。
   *
   * 週線直接擋掉：計量模組的「日波動率」「年化 ×√252」都是以
   * 日線為單位定義的，餵週線進去的話標籤寫「日」、數字是「週」，
   * 是一句看起來專業的錯話。與其給錯答案，不如說清楚不支援。 */
  function seriesInfo() {
    var st = SA.state || {};
    /* 週線：不支援，reason 交給呼叫端顯示 */
    if (st.tf === 'week') {
      return { blocked: true, why: '週線模式不支援區域選取（計量參數以「日」為單位定義），請切回日線' };
    }
    var d = st.data;
    if (!d || !d.series) return null;
    /* 使用者切過 2y／5y 時，畫面上是 state.kline.candles，
       而 range 必須跟著它，否則伺服器取的視窗不含這些日期。 */
    if (st.kline && st.kline.candles && st.kline.candles.length) {
      return { cs: st.kline.candles, range: st.klineRange || '2y' };
    }
    var daily = d.series.daily;
    if (!daily || !daily.length) return null;
    /* 預設畫面是 250 根，等同 range=1y */
    return { cs: daily, range: '1y' };
  }

  /* 由完整序列切出選取的 K 線。
   * 刻意用「畫面正在畫的那一份」，而不是另外打 /api/kline ——
   * 另打一次可能命中不同快取，於是「你框的那段」與「我算的那段」
   * 不是同一段。 */
  function candlesFor(full0, full1) {
    var info = seriesInfo();
    if (!info || info.blocked) return null;
    var cs = info.cs;
    if (full1 >= cs.length) return null;
    return cs.slice(full0, full1 + 1);
  }

  /* t（毫秒）→ YYYY-MM-DD（UTC）。
   * 必須與伺服器 lib/range-analysis 的 isoDate 一致：兩邊都用
   * toISOString，才不會因為時區差一天而少一根。 */
  function isoDay(t) {
    if (!t) return null;
    var d = new Date(t);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
  }

  function selectRange(full0, full1) {
    var info = seriesInfo();
    if (!info) {
      setStatus('圖表資料尚未就緒，請稍候再試', 'warn');
      return;
    }
    if (info.blocked) {
      setStatus(info.why, 'warn');
      return;
    }

    var cs = candlesFor(full0, full1);
    if (!cs) {
      setStatus('圖表資料尚未就緒，請稍候再試', 'warn');
      return;
    }

    /* 選取狀態同時記「索引」與「日期」：
     *   索引 → 本機畫遮罩、本機算計量參數（快）
     *   日期 → 送給伺服器（跨端唯一不會有基準歧義的座標）
     * 兩者都是一對一的，所以不會出現「畫的是 A、算的是 B」。 */
    var firstDay = isoDay(cs[0].t);
    var lastDay = isoDay(cs[cs.length - 1].t);
    state.sel = {
      i0: full0,
      i1: full1,
      count: full1 - full0 + 1,
      from: firstDay,
      to: lastDay,
      range: info.range,
    };

    /* 先在本地算計量參數 — 不等網路，面板立刻有數字。
     * 這是整個模組最重要的一步：使用者放開滑鼠的瞬間就看到東西，
     * 而不是看著轉圈。 */
    var RM = window.RangeMetrics;
    var m = RM ? RM.compute(cs) : null;
    state.metrics = m;

    openPanel();
    if (!m || !m.ok) {
      renderMetricsBlocked(m);
      renderSummaryBlocked(m);
      renderAiIdle('資料不足，未進行 AI 分析');
      setStatus('選取範圍資料不足', 'warn');
      return;
    }

    renderSummary(m);
    renderMetrics(m);
    paintSelectionOverlay();

    /* 再打 API 取趨勢／支撐壓力／型態（較重的判讀）。
     * 這一步是非阻塞的：面板已經顯示數字，這只是補上第二、三塊。 */
    fetchHeavy(state.sel);
  }

  function paintSelectionOverlay() {
    var gm = geom();
    if (!gm || !state.sel) return;
    /* 用「可見區間」的索引重畫底色。state.sel 是完整座標，
       要扣掉 viewStart 才是可見座標。 */
    var v0 = state.sel.i0 - (gm.g.viewStart || 0);
    var v1 = state.sel.i1 - (gm.g.viewStart || 0);
    var el = marqueeEl();
    if (!el) return;
    /* 完全在視窗外就不畫（縮放後可能整個跑出去） */
    if (v1 < 0 || v0 > gm.g.n - 1) { el.hidden = true; return; }
    paintMarquee(gm.g, Math.max(0, v0), Math.min(gm.g.n - 1, v1));
    el.classList.add('is-committed');
  }

  /* 打伺服器取「較重的判讀」。
   *
   * 傳日期而不傳索引 —— 這是上面 seriesInfo 那段註解講的座標錯誤的修正。
   * 伺服器收到 from/to 後用它自己的序列按日期篩選，不論它那份是
   * 250 根還是 501 根，篩出來的交易日都一樣。索引只在瀏覽器內部用。
   *
   * range 仍要傳：它決定伺服器取多長的序列。若選取的是 5y 的一小段，
   * 傳 range=1y 會讓伺服器取到不含該段日期的資料，篩完變成空的。 */
  function fetchHeavy(sel) {
    if (!state.symbol) return;
    var s = sel || state.sel;
    if (!s || !s.from || !s.to) return;

    state.running = true;
    renderAiLoading();
    setStatus('已選取 ' + s.count + ' 根 K 線，正在分析…', 'busy');

    var url = '/api/range-analysis?symbol=' + encodeURIComponent(state.symbol)
      + '&from=' + s.from + '&to=' + s.to
      + '&range=' + encodeURIComponent(s.range || '1y');

    fetch(url, { headers: { Accept: 'application/json' } })
      .then(function (r) {
        /* HTTP 層的錯誤也要讀 body：伺服器的錯誤訊息比
           「HTTP 400」有用得多（例如索引越界會說實際有幾根）。 */
        return r.json().then(function (j) {
          return { status: r.status, body: j };
        }, function () {
          return { status: r.status, body: null };
        });
      })
      .then(function (res) {
        state.running = false;
        var j = res.body;

        if (!j) {
          renderHeavyError('伺服器回應格式錯誤', true);
          setStatus('分析失敗：伺服器回應格式錯誤', 'error');
          return;
        }

        if (j.ok === false) {
          var err = j.error || {};
          renderHeavyError(err.message || '無法取得分析結果', true, err.hint);
          setStatus('分析失敗：' + (err.message || '無法取得分析結果'), 'error');
          return;
        }

        /* 請求成功但算不出結論（根數不足、無交易日…）。
           這時**仍然**要顯示面板，只是第二、三塊改成說明原因。 */
        if (j.analyzeOk === false) {
          state.last = j;
          var why = (j.blockers && j.blockers.length)
            ? j.blockers.join('；')
            : '此區間資料不足以分析';
          renderHeavyBlocked(why);
          /* 用 s.count 而不是 state.sel.count：等待期間使用者可能
             已經重選或換標的，state.sel 會被清成 null，那時讀 .count
             會丟 TypeError。回應永遠對應「這次請求的選取」（captured s）。 */
          setStatus('已選取 ' + s.count + ' 根，但資料不足以判讀', 'warn');
          return;
        }

        state.last = j;
        /* 順序很重要：先套用伺服器的權威數字，再附加走勢判讀。
         *
         * 反過來的話會出一個很難查的 bug：renderHeavy 把判讀區
         * append 到 #raMetrics 尾端，接著 renderMetrics 用 innerHTML
         * 覆寫整個區塊，剛 append 的判讀區就被一起抹掉了。
         * 症狀是「AI 按鈕出來了、方格有數字，但看不到走勢判讀」——
         * 而 renderHeavy 明明跑過了，log 上看不出問題。
         *
         * 伺服器算的數字是權威版本（它才是 AI 引用的那一份），
         * 若與本地算的不同，以伺服器為準。 */
        if (j.metrics && j.metrics.ok) {
          state.metrics = j.metrics;
          renderMetrics(j.metrics);
        }
        renderHeavy(j);
        renderAiReady();
        setStatus('已選取 ' + s.count + ' 根 K 線（'
          + fmtDate(j.range && j.range.actualFrom ? Date.parse(j.range.actualFrom) : null)
          + ' – '
          + fmtDate(j.range && j.range.actualTo ? Date.parse(j.range.actualTo) : null)
          + '）', 'ok');
      })
      .catch(function (e) {
        state.running = false;
        renderHeavyError('連線失敗：' + (e && e.message ? e.message : '未知錯誤'), true);
        setStatus('分析失敗：連線中斷，可重試', 'error');
      });
  }

  /* ---------------- 面板：開關與定位 ---------------- */

  function openPanel() {
    var p = $('raPanel');
    if (!p) return;
    p.hidden = false;
    state.open = true;
    /* 先顯示再定位：hidden 的元素量不到尺寸，
       在那之前算位置只會得到 0，面板會黏在左上角。 */
    positionPanel();
    requestAnimationFrame(positionPanel);
  }

  function closePanel() {
    var p = $('raPanel');
    if (!p) return;
    p.hidden = true;
    state.open = false;
    var el = $('raMarquee');
    if (el) { el.hidden = true; el.classList.remove('is-committed'); }
  }

  function clearSelection() {
    closePanel();
    state.sel = null;
    state.last = null;
    state.metrics = null;
    state.aiDone = false;
    setStatus('尚未選取　·　在圖上按住拖曳即可框選，放開後自動分析', null);
    var r = $('raRecent');
    if (r) r.hidden = true;
  }

  /* 面板定位：貼在選取區旁邊，優先放在右側；右側不夠就放左側；
     兩側都不夠就放在上方或下方，總之**不覆蓋選取區**。
     這是需求明文要求的一點，也是這個函式存在的唯一理由。 */
  function positionPanel() {
    var p = $('raPanel');
    var cv = $('priceChart');
    var gm = geom();
    if (!p || !cv || !gm || !state.sel || p.hidden) return;

    var cvRect = cv.getBoundingClientRect();
    var pw = p.offsetWidth;
    var ph = p.offsetHeight;
    var vw = window.innerWidth;
    var vh = window.innerHeight;

    /* 選取區在「視窗座標」中的左右界 */
    var v0 = Math.max(0, state.sel.i0 - (gm.g.viewStart || 0));
    var v1 = Math.min(gm.g.n - 1, state.sel.i1 - (gm.g.viewStart || 0));
    var selLeft = cvRect.left + gm.g.xOf(v0) - gm.g.slot / 2;
    var selRight = cvRect.left + gm.g.xOf(v1) + gm.g.slot / 2;
    var selTop = cvRect.top + gm.g.padT;
    var selBottom = cvRect.top + gm.g.padT + gm.g.plotH;

    var left;
    var top;

    /* 窄螢幕（手機）：一律貼齊底部，變成底部抽屜。
       在手機上「放在選取區旁邊」等於必然遮住一大塊圖，
       而且手指會擋住面板。改成底部固定、可捲動，是唯一合理的選擇。 */
    if (vw <= 720) {
      p.classList.add('is-bottom');
      p.style.left = '0px';
      p.style.top = 'auto';
      p.style.right = '0px';
      p.style.bottom = '0px';
      p.style.maxHeight = Math.min(vh * 0.62, vh - 60) + 'px';
      return;
    }
    p.classList.remove('is-bottom');
    p.style.bottom = 'auto';
    p.style.right = 'auto';
    p.style.maxHeight = Math.min(vh - 2 * VIEWPORT_PAD, 640) + 'px';

    /* 右側放得下？ */
    if (selRight + PANEL_GAP + pw <= vw - VIEWPORT_PAD) {
      left = selRight + PANEL_GAP;
    } else if (selLeft - PANEL_GAP - pw >= VIEWPORT_PAD) {
      left = selLeft - PANEL_GAP - pw;
    } else {
      /* 兩側都放不下（選取區幾乎佔滿寬度）：
         放在圖的上方或下方，且不覆蓋整個圖。
         這裡選「貼齊右緣、垂直置中」，並限制高度，
         至少讓選取區的上下仍可見。 */
      left = vw - pw - VIEWPORT_PAD;
      p.classList.add('is-floating');
    }

    /* 垂直：與選取區上緣對齊，但不超出視窗 */
    top = selTop;
    if (top + ph > vh - VIEWPORT_PAD && top + ph > selBottom) {
      top = Math.max(VIEWPORT_PAD, vh - ph - VIEWPORT_PAD);
    }
    top = Math.max(VIEWPORT_PAD, Math.min(top, vh - ph - VIEWPORT_PAD));

    /* 最終防線：若算出來的位置仍與選取區重疊，往右推。
     * 這一步不能省——上面三個分支在極端情況下（面板很寬、
     * 選取區置中）仍可能重疊。 */
    var overlaps = !(left + pw < selLeft || left > selRight
      || top + ph < selTop || top > selBottom);
    if (overlaps) {
      var candidate = selRight + PANEL_GAP;
      if (candidate + pw <= vw - VIEWPORT_PAD) left = candidate;
      else left = Math.max(VIEWPORT_PAD, selLeft - PANEL_GAP - pw);
    }

    p.style.left = Math.round(left) + 'px';
    p.style.top = Math.round(top) + 'px';
  }

  /* ---------------- 面板：三塊內容 ---------------- */

  function setStatus(msg, kind) {
    var el = $('raStatus');
    if (!el) return;
    el.textContent = msg;
    el.className = 'ra-status' + (kind ? ' is-' + kind : '');
  }

  /* ── 第 1 塊：選取摘要 ─────────────────────────────────────
     只放「你選了哪一段」，不放任何計算結果。
     這樣使用者一眼就能確認「我框到的和我想要的是同一段」。 */
  function renderSummary(m) {
    var el = $('raSummary');
    if (!el) return;
    var v = m.values;
    el.innerHTML = '<h4 class="ra-h">選取摘要</h4>'
      + '<div class="ra-sum-row">'
      + '<span class="ra-sum-k">期間</span>'
      + '<span class="ra-sum-v">' + esc(fmtDate(v.firstT)) + ' – ' + esc(fmtDate(v.lastT)) + '</span>'
      + '</div>'
      + '<div class="ra-sum-row">'
      + '<span class="ra-sum-k">資料筆數</span>'
      + '<span class="ra-sum-v">' + v.bars + ' 根 K 線'
      + (m.thin ? '<span class="ra-warn-inline">樣本偏少</span>' : '') + '</span>'
      + '</div>'
      + '<div class="ra-sum-row">'
      + '<span class="ra-sum-k">價格區間</span>'
      + '<span class="ra-sum-v">' + num(v.low) + ' – ' + num(v.high) + '</span>'
      + '</div>'
      + (m.notes && m.notes.length
        ? '<p class="ra-note">' + esc(m.notes.join('；')) + '</p>' : '');

    updateTitle(v);
  }

  function renderSummaryBlocked(m) {
    var el = $('raSummary');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">選取摘要</h4>'
      + '<p class="ra-blocked-text">'
      + esc(m && m.reason ? m.reason : '選取範圍內的資料不足') + '</p>'
      + '<p class="ra-blocked-hint">請拖曳選取至少 ' + MIN_BARS
      + ' 根 K 線（建議 10 根以上）。</p>';
    updateTitle(null);
  }

  function updateTitle(v) {
    var t = $('raPanelTitle');
    var sc = $('raPanelScope');
    if (!t || !sc) return;
    t.textContent = '區域分析';
    if (!v) { sc.textContent = '資料不足'; return; }
    sc.textContent = v.bars + ' 根　·　' + fmtDate(v.firstT) + ' – ' + fmtDate(v.lastT);
  }

  /* ── 第 2 塊：計量參數 ─────────────────────────────────────
     每一格都附 definition（hover 顯示）。不附的話，
     「變異程度 24.74%」這種數字使用者無從判斷是高還是低。 */
  function renderMetrics(m) {
    var el = $('raMetrics');
    if (!el) return;
    var cells = (m.metrics || []).map(function (x) {
      var tone = x.tone ? ' is-' + x.tone : '';
      return '<div class="ra-cell"'
        + (x.definition ? ' title="' + esc(x.definition) + '"' : '')
        + '>'
        + '<span class="ra-cell-k">' + esc(x.label) + '</span>'
        + '<span class="ra-cell-v' + tone + '">' + esc(x.display) + '</span>'
        + '<span class="ra-cell-u">' + esc(x.unit || '') + '</span>'
        + '</div>';
    }).join('');
    /* 保留既有的走勢判讀區：renderMetrics 會被呼叫兩次
       （本地算完一次、伺服器回來再覆寫一次），第二次若直接
       覆寫 innerHTML，第一次附加的判讀區就消失了。 */
    var keepJudge = el.querySelector('.ra-judge-box');
    el.innerHTML = '<h4 class="ra-h">計量參數</h4>'
      + '<div class="ra-grid">' + cells + '</div>'
      + '<p class="ra-foot">滑過任一格可看計算定義。數字依實際交易日的 K 線計算。</p>';
    if (keepJudge) el.appendChild(keepJudge);
  }

  function renderMetricsBlocked(m) {
    var el = $('raMetrics');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">計量參數</h4>'
      + '<p class="ra-blocked-text">'
      + esc(m && m.reason ? m.reason : '無法計算') + '</p>';
  }

  /* ── 第 3 塊：AI 分析 ──────────────────────────────────────
     固定三區塊：重點摘要 / 異常或趨勢說明 / 可行建議。
     資料不足時三塊都要出現，各自說明自己的狀態——
     只顯示一句「無法分析」會讓人以為功能壞了。 */
  function renderAiIdle(msg) {
    var el = $('raAi');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<p class="ra-idle">' + esc(msg || '尚未開始') + '</p>';
  }

  function renderAiLoading() {
    var el = $('raAi');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-loading" role="status" aria-live="polite">'
      + '<span class="ra-spinner" aria-hidden="true"></span>'
      + '<span>正在解讀這段走勢…</span>'
      + '</div>'
      + '<p class="ra-foot">計量參數已先顯示，這一步不影響上面的數字。</p>';
    state.aiDone = false;
  }

  function renderAiReady() {
    var el = $('raAi');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<p class="ra-idle">數字已就緒。按下按鈕取得白話說明。</p>'
      + '<button type="button" class="ra-ai-btn" id="raAiBtn">'
      + '<span class="ra-ai-txt">用白話說明</span>'
      + '</button>'
      + '<p class="ra-ai-note" id="raAiNote"></p>';
    bindAiBtn();
  }

  function bindAiBtn() {
    var b = $('raAiBtn');
    if (!b || b.dataset.bound) return;
    b.dataset.bound = '1';
    b.addEventListener('click', function () { runAi(); });
  }

  function runAi() {
    if (state.aiRunning || !state.sel) return;
    state.aiRunning = true;
    var el = $('raAi');
    if (el) {
      el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
        + '<div class="ra-loading" role="status" aria-live="polite">'
        + '<span class="ra-spinner" aria-hidden="true"></span>'
        + '<span>正在生成說明，約 5–15 秒…</span>'
        + '</div>'
        + '<p class="ra-foot">期間圖表仍可縮放與平移，不會被鎖住。</p>';
    }

    /* 與 fetchHeavy 同一套座標契約：送日期，不送索引。 */
    var url = '/api/range-analysis?symbol=' + encodeURIComponent(state.symbol)
      + '&from=' + state.sel.from + '&to=' + state.sel.to
      + '&range=' + encodeURIComponent(state.sel.range || '1y')
      + '&ai=1';

    fetch(url, { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        state.aiRunning = false;
        if (!j || j.ok === false) {
          renderAiError('AI 說明暫時無法取得', true);
          return;
        }
        if (j.analyzeOk === false) {
          renderAiBlocked(j.blockers);
          return;
        }
        renderAiSections(j.narrative, j);
      })
      .catch(function () {
        state.aiRunning = false;
        renderAiError('AI 說明暫時無法取得（連線中斷）', true);
      });
  }

  /* 三區塊渲染。nav.sections 恆為 3 段（見 lib/range-ai.js 的 parseSections），
     但模型可能漏寫某段，那時 state='missing'，要明確顯示「未提供」。 */
  function renderAiSections(nav, j) {
    var el = $('raAi');
    if (!el) return;
    var secs = (nav && nav.sections) || [];
    if (!secs.length) {
      renderAiError('AI 回應格式不符', true);
      return;
    }
    state.aiDone = true;

    var meta = nav.mode === 'llm'
      ? '<span class="ra-ai-mode is-llm">AI 敘述</span>'
      : '<span class="ra-ai-mode is-rule">固定格式敘述</span>';
    if (nav.note) meta += '<span class="ra-ai-meta-note">' + esc(nav.note) + '</span>';

    var body = secs.map(function (s) {
      var missing = s.state === 'missing';
      return '<div class="ra-sec' + (s.state === 'blocked' ? ' is-blocked' : '')
        + (missing ? ' is-missing' : '') + '">'
        + '<h5 class="ra-sec-t">' + esc(s.title) + '</h5>'
        + '<p class="ra-sec-b">'
        + (missing ? '這一段未提供（模型未輸出此區塊）' : esc(s.body))
        + '</p></div>';
    }).join('');

    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-ai-meta">' + meta + '</div>'
      + body
      + '<div class="ra-ai-actions">'
      + '<button type="button" class="ra-btn-mini" id="raAiAgain">重新生成</button>'
      + '</div>';
    var again = $('raAiAgain');
    if (again) again.addEventListener('click', runAi);
  }

  function renderAiBlocked(blockers) {
    var el = $('raAi');
    if (!el) return;
    var why = (blockers && blockers.length) ? blockers.join('；') : '資料不足';
    /* 三塊都出現，理由各不同。 */
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-sec is-blocked">'
      + '<h5 class="ra-sec-t">重點摘要</h5>'
      + '<p class="ra-sec-b">無法產生摘要：' + esc(why) + '。</p></div>'
      + '<div class="ra-sec is-blocked">'
      + '<h5 class="ra-sec-t">異常或趨勢說明</h5>'
      + '<p class="ra-sec-b">選取範圍內的 K 線不足，無法判斷趨勢或異常波動。'
      + '為避免臆測，這裡不提供推測性描述。</p></div>'
      + '<div class="ra-sec is-blocked">'
      + '<h5 class="ra-sec-t">可行建議</h5>'
      + '<p class="ra-sec-b">資料不足時不提供觀察重點。請改選較長的區間後重新分析。</p></div>'
      + '<div class="ra-ai-actions">'
      + '<button type="button" class="ra-btn-mini" id="raReselect2">重新選取</button>'
      + '</div>';
    var b = $('raReselect2');
    if (b) b.addEventListener('click', startReselect);
  }

  function renderAiError(msg, retry) {
    var el = $('raAi');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-error">'
      + '<p class="ra-error-t">' + esc(msg) + '</p>'
      + '<p class="ra-error-h">上面的計量參數不受影響，已算出的數字仍然有效。</p>'
      + (retry
        ? '<button type="button" class="ra-btn-mini is-primary" id="raAiRetry">重試</button>'
        : '')
      + '</div>';
    var b = $('raAiRetry');
    if (b) b.addEventListener('click', runAi);
  }

  /* 伺服器回來的「走勢判讀」併入計量區尾端，不另開第四塊。
     需求明定三塊（摘要／計量／AI），所以趨勢判讀只能附在
     計量參數下面，以「走勢判讀」小標呈現。
     這樣既保住三塊結構，又不會讓使用者少看到方向結論。 */
  function judgeBox(create) {
    var el = $('raMetrics');
    if (!el) return null;
    var box = el.querySelector('.ra-judge-box');
    if (!box && create) {
      box = document.createElement('div');
      box.className = 'ra-judge-box';
      el.appendChild(box);
    }
    return box || null;
  }

  function renderHeavy(j) {
    var t = j.trend || {};
    var box = judgeBox(true);
    if (!box) return;
    box.innerHTML = '<h5 class="ra-sub2">走勢判讀</h5>'
      + '<div class="ra-judge">'
      + '<span class="ra-judge-tag is-' + esc(t.direction || 'flat') + '">'
      + esc(t.directionLabel || '未定') + '</span>'
      + '<span class="ra-judge-txt">'
      + esc(buildJudgeText(j)) + '</span>'
      + '</div>';
    /* 這裡不呼叫 renderAiReady()：呼叫端在同一個 then 裡已經做了，
       重複呼叫會重建按鈕、把 data-bound 標記與事件一起丟掉。 */
  }

  /* 走勢判讀的一句話，全部由已算好的欄位組成，不含推論。 */
  function buildJudgeText(j) {
    var t = j.trend || {};
    var parts = [];
    if (t.changePct != null) parts.push('變動 ' + num(t.changePct, 2) + '%');
    if (t.slopePerDay != null) parts.push('斜率 ' + num(t.slopePerDay, 4) + '%/日');
    var l = j.levels || {};
    if (l.supports && l.supports.length) {
      parts.push('支撐 ' + l.supports.map(function (s) { return num(s.price); }).join('、'));
    }
    if (l.resistances && l.resistances.length) {
      parts.push('壓力 ' + l.resistances.map(function (s) { return num(s.price); }).join('、'));
    }
    if (j.flatNotice) parts.push('未達趨勢門檻，屬盤整');
    return parts.length ? parts.join('　·　') : '無足夠特徵可判讀';
  }

  function renderHeavyBlocked(why) {
    var box = judgeBox(true);
    if (!box) return;
    box.innerHTML = '<h5 class="ra-sub2">走勢判讀</h5>'
      + '<p class="ra-blocked-text">' + esc(why) + '</p>';
    renderAiBlocked([why]);
  }

  function renderHeavyError(msg, retry, hint) {
    var el = $('raAi');
    if (!el) return;
    el.innerHTML = '<h4 class="ra-h">AI 分析</h4>'
      + '<div class="ra-error">'
      + '<p class="ra-error-t">' + esc(msg) + (hint ? '　' + esc(hint) : '') + '</p>'
      + '<p class="ra-error-h">上面的計量參數已算出，不受影響。</p>'
      + (retry
        ? '<button type="button" class="ra-btn-mini is-primary" id="raHeavyRetry">重試</button>'
        : '')
      + '</div>';
    var b = $('raHeavyRetry');
    if (b) {
      b.addEventListener('click', function () {
        if (state.sel) fetchHeavy(state.sel);
      });
    }
  }

  /* ---------------- 重選 / 關閉 ---------------- */

  function startReselect() {
    closePanel();
    var cv = $('priceChart');
    if (cv) cv.classList.add('is-reselect-hint');
    setStatus('重新框選：在圖上按住拖曳即可。按 Esc 取消。', 'busy');
    later(function () {
      if (cv) cv.classList.remove('is-reselect-hint');
    }, 2400);
  }

  function bindPanel() {
    var close = $('raPanelClose');
    if (close) close.addEventListener('click', closePanel);
    var re = $('raReselect');
    if (re) re.addEventListener('click', startReselect);

    var jump = $('raJump');
    if (jump) {
      jump.addEventListener('click', function (ev) {
        ev.preventDefault();
        var cv = $('priceChart');
        if (!cv) return;
        cv.scrollIntoView({ behavior: 'smooth', block: 'center' });
        cv.focus({ preventScroll: true });
        cv.classList.add('is-reselect-hint');
        later(function () { cv.classList.remove('is-reselect-hint'); }, 2400);
      });
    }

    /* Esc 關閉面板並清除選取。
       監聽在 document 而不是面板上：使用者可能已經點到別處，
       焦點不在面板內，但 Esc 仍應有效。 */
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') return;
      if (!state.open) return;
      closePanel();
      clearSelection();
    });

    /* 視窗尺寸變化時重新定位（面板是 fixed，不會自動跟著選取區） */
    window.addEventListener('resize', function () {
      if (!state.open) return;
      /* 改尺寸後可見區間可能整個變了，先重畫底色再定位 */
      paintSelectionOverlay();
      positionPanel();
    });

    /* 圖表捲出視窗時把面板收掉：
       面板是 fixed，圖捲走後它會孤零零留在畫面上，
       使用者會以為那是別的東西。 */
    window.addEventListener('scroll', function () {
      if (!state.open) return;
      var cv = $('priceChart');
      if (!cv) return;
      var r = cv.getBoundingClientRect();
      if (r.bottom < 80 || r.top > window.innerHeight - 80) closePanel();
    }, { passive: true });
  }

  /* ---------------- 綁定圖表事件 ---------------- */

  function bindChart() {
    var cv = $('priceChart');
    if (!cv || cv.dataset.raBound) return;
    cv.dataset.raBound = '1';

    /* 用 pointer 事件而不是 mouse + touch 兩套：
     * Pointer Events 把滑鼠、觸控、觸控筆統一成一套，
     * 不必維護兩份幾乎相同的邏輯（app.js 那裡就是兩份，
     * 這也是它難改的原因之一）。 */
    cv.addEventListener('pointerdown', function (ev) {
      if (ev.button != null && ev.button !== 0) return;
      /* Alt／中鍵 → 交給 app.js 的平移邏輯，這裡不插手 */
      if (ev.altKey) return;
      if (beginDrag(ev.clientX, ev.clientY, ev)) {
        /* 必須捕獲指標：在圖上按下後滑到圖外仍要收到事件，
           否則使用者拖出邊界就「卡住」，放開也收不到。 */
        try { cv.setPointerCapture(ev.pointerId); } catch (e) { /* 舊瀏覽器忽略 */ }
      }
    });

    cv.addEventListener('pointermove', function (ev) {
      if (!state.drag) return;
      updateDrag(ev.clientX, ev.clientY);
    });

    cv.addEventListener('pointerup', function (ev) {
      if (!state.drag) return;
      endDrag();
      try { cv.releasePointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }
    });

    /* pointercancel：系統手勢（例如從螢幕邊緣滑入）會中斷拖曳。
       沒有這個，狀態會卡在「拖曳中」而框選再也不生效。 */
    cv.addEventListener('pointercancel', function () {
      state.drag = null;
      var el = $('raMarquee');
      if (el) el.hidden = true;
      showDragHint('', 0, 0);
      cv.classList.remove('is-selecting');
    });

    /* 雙指縮放／滾輪縮放後，選取區的像素位置變了，要重畫。
       用 wheel 與 touchmove 監聽而不是改 drawChart：
       我們只重畫那個 div，不動 canvas。 */
    cv.addEventListener('wheel', function () { later(paintSelectionOverlay, 60); }, { passive: true });
    cv.addEventListener('touchmove', function () { later(paintSelectionOverlay, 90); }, { passive: true });

    /* 拖曳中禁止瀏覽器把 pointermove 當成捲動手勢 */
    cv.style.touchAction = 'pan-y pinch-zoom';
  }

  /* ---------------- 對外 ---------------- */

  SA.rangeAnalysis = {
    /* app.js 每次成功查詢後呼叫 */
    setSymbol: function (sym) {
      var changed = state.symbol !== sym;
      state.symbol = sym || null;
      if (changed) {
        clearTimers();
        clearSelection();
        state.running = false;
        state.aiRunning = false;
      }
    },
    /* 供測試與「重選」按鈕用 */
    clear: clearSelection,
    reselect: startReselect,
    /* 對外暴露少量狀態，供端到端測試斷言 */
    _state: state,
    _const: { MIN_BARS: MIN_BARS, MAX_BARS: MAX_BARS, DRAG_THRESHOLD: DRAG_THRESHOLD },
    /* 讓測試能直接觸發一次選取，不必真的模擬拖曳 */
    _selectForTest: function (i0, i1) { selectRange(i0, i1); },
    init: function () {
      bindPanel();
      bindChart();
    },
  };

  /* DOM 就緒即初始化。
     #priceChart 由靜態 HTML 提供（個股頁），不依賴 app.js 建立，
     所以不必等它——但 setSymbol 要等 app.js 呼叫。 */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { SA.rangeAnalysis.init(); });
  } else {
    SA.rangeAnalysis.init();
  }
})();
